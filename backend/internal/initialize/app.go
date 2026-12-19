package initialize

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"net/http"
	"os"
	"os/exec"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
	"go.uber.org/zap"
	"gorm.io/gorm"

	"video-canvas/internal/cache"
	"video-canvas/internal/canvasdoc"
	"video-canvas/internal/config"
	"video-canvas/internal/drama"
	"video-canvas/internal/handler"
	agenthandler "video-canvas/internal/handler/agent"
	"video-canvas/internal/hualong"
	"video-canvas/internal/llmgateway"
	"video-canvas/internal/llmgateway/llmlog"
	"video-canvas/internal/mailer"
	"video-canvas/internal/middleware"
	"video-canvas/internal/model"
	"video-canvas/internal/pkg/idcodec"
	"video-canvas/internal/pkg/logger"
	"video-canvas/internal/pkg/videoframe"
	"video-canvas/internal/pkg/ws"
	"video-canvas/internal/provider"
	"video-canvas/internal/provider/arkasset"
	"video-canvas/internal/provider/fx"
	"video-canvas/internal/provider/plugin"
	"video-canvas/internal/provider/pluginrunner"
	"video-canvas/internal/provider/queue"
	"video-canvas/internal/release"
	"video-canvas/internal/repository"
	"video-canvas/internal/router"
	"video-canvas/internal/service"
	agentsvc "video-canvas/internal/service/agent"
	"video-canvas/internal/stepkit"
	"video-canvas/internal/storage"
	"video-canvas/internal/updater"
	"video-canvas/pkg/version"
)

type App struct {
	fx     *fx.Service
	cfg    *config.Config
	db     *gorm.DB
	rdb    *redis.Client
	server *http.Server

	hub          *ws.Hub                      // WebSocket 连接管理，退出时需要显式关闭（Shutdown 不会等已劫持的连接）
	taskQueue    *queue.Runtime               // 生成任务队列（River）：本实例是否执行任务由 ai.worker.enabled 决定，但入队和后台操作总是可用
	queueConn    *pgxpool.Pool                // 队列用来 LISTEN 新任务通知的专用连接池，退出时关闭
	skills       *agentsvc.SkillService       // Agent 技能库；后台周期清理过期暂存和待删除的版本
	agent        *agentRuntime                // 画布 Agent 的桥和运行进程；agent.enabled=false 时为 nil
	runnerStop   func()                       // 停止 plugin-runner 子进程的监督并结束进程；非 spawn 模式为 nil
	assets       *service.AssetService        // 素材服务；后台定期用它清理过期未登记的直传对象
	localRuntime *service.LocalRuntimeService // 用户创作的临时内存计算，退出时停止清理与轮询
	localAgent   *service.LocalAgentService   // 文字计算的受限内存与最小幂等回执
	loginLogs    *service.LoginLogCleaner     // 登录记录清理器；后台每天清理超过保留天数的记录
	cliDevices   *service.CLIDeviceCleaner    // 命令行设备授权清理器；后台每天清理过期的设备码
	observe      *agentsvc.ObserveService     // Agent 运行观测；后台每天清理超过 30 天的工具参数和结果
	payment      *service.PaymentService      // 积分充值；后台每 30 秒补单、处理超时订单
}

// NewApp 初始化基础设施并手动组装依赖：repository -> service -> handler -> router。
func NewApp(cfg *config.Config) (*App, error) {
	db, err := NewDB(cfg.Database)
	if err != nil {
		return nil, err
	}
	rdb, err := NewRedis(cfg.Redis)
	if err != nil {
		closeDB(db)
		return nil, err
	}

	// 用户
	userRepo := repository.NewUserRepository(db)
	userCache := cache.NewUserCache(rdb)
	// 注册 / 系统设置 / 邮件：设置库值优先、config 兜底；SMTP 密码复用 ai_secrets 的加密（APP_AI_SECRET_KEY），
	// 发信与主机校验都经 netguard，拒绝内网 / 回环 / 链路本地
	auditRepo := repository.NewAdminAuditRepository(db)
	settingsSvc := service.NewSettingsService(repository.NewSystemSettingRepository(db), auditRepo)
	pricingRepo := repository.NewSystemSettingRepository(db)
	pricingSvc := service.NewPricingSettingsService(pricingRepo, nil)
	smtpSvc := service.NewSMTPService(repository.NewSMTPSettingRepository(db), mailer.NewSMTPSender(nil), auditRepo, cfg.AI.SecretKey, service.NewNetguardHostChecker())
	userSvc := service.NewUserService(service.UserDeps{
		Repo: userRepo, Cache: userCache, Codes: cache.NewRegisterCodeStore(rdb), Policy: settingsSvc, Mail: smtpSvc,
		JWTSecret: cfg.JWT.Secret, JWTIssuer: cfg.JWT.Issuer, JWTExpireHours: cfg.JWT.ExpireHours,
		Debug: cfg.Server.Mode == "debug", // 仅 debug 模式把验证码打到日志
	})

	// 对外 ID 编码：画布 ID 等以十六进制串暴露，库里主键不变
	idKey := cfg.Server.IDKey
	if idKey == "" {
		idKey = cfg.JWT.Secret
	}
	idcodec.Init(idKey)

	// 实时推送的连接中心：画布节点级编辑等业务写库后经它推给浏览器（ticket 存储在下面按 Redis 是否开启创建）
	hub := ws.NewHub()

	// 画布
	canvasProjectRepo := repository.NewCanvasProjectRepository(db)

	// 命令行：设备授权签发的是同一套 JWT（含 token_version，改密码后同样失效）。
	cliDeviceRepo := repository.NewCLIDeviceRepository(db)
	cliDeviceSvc := service.NewCLIDeviceService(service.CLIDeviceDeps{
		Repo: cliDeviceRepo, Users: userRepo, Issuer: userSvc, TokenDays: settingsSvc,
		Limiter: cache.NewRegisterCodeStore(rdb), // 申请设备码免登录，按 IP 限频；Redis 关闭时降级为进程内存
	})

	// AI 配置（平台协议 / 模型 / 凭证）：service 同时是 provider.Registry 与 provider.SecretResolver
	aiConfigRepo := repository.NewAIConfigRepository(db)
	aiChannelRepo := repository.NewAIChannelRepository(db)
	aiPluginRepo := repository.NewAIPluginRepository(db)
	aiCfgSvc := service.NewAIConfigService(aiConfigRepo, aiChannelRepo, aiPluginRepo, cfg.AI.SecretKey)
	// 华龙网关联动：用户密钥模式（计费归用户）+ 卫星登录客户端
	hualongCredentialSvc := service.NewHualongCredentialService(repository.NewHualongCredentialRepository(db), aiCfgSvc, aiCfgSvc)
	userGW := service.NewUserGatewayService(&cfg.Gateway, aiCfgSvc, aiCfgSvc)
	userGW.SetCredentialService(hualongCredentialSvc)
	if cfg.AI.SecretKey == "" {
		logger.Warn("未配置 ai.secret_key（环境变量 APP_AI_SECRET_KEY），管理端无法设置或读取平台凭证，生成任务将无法提交")
	}

	// 素材存储：存储配置在数据库里（后台“存储配置”管理），密钥复用 AI 配置的加密存储（ai_secrets），
	// 所以 AI 配置服务要先建。Registry 按 id 解析存储并缓存客户端；写入用默认存储，读取按素材记录的 storage_id。
	storageRepo := repository.NewStorageConfigRepository(db)
	storageSvc := service.NewStorageConfigService(storageRepo, aiCfgSvc, aiChannelRepo, nil, cfg.Storage)
	if err := bootstrapStorage(db, storageSvc, cfg.Storage); err != nil {
		closeRedis(rdb)
		closeDB(db)
		return nil, err
	}
	storeRegistry := storage.NewRegistry(storageSvc, 30*time.Second)
	storageSvc.SetInvalidator(storeRegistry)
	assetRepo := repository.NewAssetRepository(db)
	assetSvc := service.NewAssetService(assetRepo, storeRegistry, cfg.Storage) // 同时是 provider.AssetStore 和 provider.AssetSaver
	assetSvc.SetUploadIntents(repository.NewUploadIntentRepository(db))        // 开启浏览器直传
	// 画布列表的封面：素材 key 换成稳定的 /files 地址并带 v=thumb 取缩略图（没有处理服务时服务端回退到原图）
	canvasProjectSvc := service.NewCanvasProjectService(canvasProjectRepo,
		service.WithCoverURL(func(key string) string { return assetSvc.FileURL(key) + "?v=thumb" }),
		service.WithCanvasBroadcaster(hub),                             // 节点级编辑写库后推 canvas.patch
		service.WithCanvasModelOps(service.RegistryModelOps(aiCfgSvc))) // 按模型能力校验 mode，与 Agent 一致
	// 图片处理服务：给素材所在存储配置的云厂商缩略图 / 视频封面；素材服务通过它解析 /files?v=thumb|poster
	processorSvc := service.NewImageProcessorService(repository.NewImageProcessorRepository(db), storageRepo, storeRegistry, service.NewHTTPProcessorFetcher())
	assetSvc.SetVariantResolver(processorSvc)
	assetSvc.SetAvatarLocator(userRepo) // /files/avatars/... 从用户表反查头像所在的存储

	// 登录页展示：条目引用素材表里的视频 / 封面，地址复用素材服务的稳定地址（/files/<key>），设置走 system_settings 键值表；
	// 后台素材库列表另需生成任务（带出提示词 / 模型名）和用户名（显示作者）
	showcaseSvc := service.NewShowcaseService(service.ShowcaseDeps{
		Items: repository.NewShowcaseRepository(db), Assets: assetRepo, Views: assetSvc,
		Tasks: repository.NewGenerationTaskRepository(db), Users: userRepo,
		Settings: repository.NewSystemSettingRepository(db), Audit: auditRepo,
	})

	// 首页公告：全站共享的运营内容，后台写操作进审计
	announcementSvc := service.NewAnnouncementService(service.AnnouncementDeps{
		Repo: repository.NewAnnouncementRepository(db), Audit: auditRepo,
	})

	// 实时推送：Redis 开启时 ticket 存 Redis，关闭时降级为进程内存
	ticketStore := ws.NewTicketStore(rdb)

	runnerClient, runnerStop, err := newPluginRunnerClient(cfg)
	if err != nil {
		closeRedis(rdb)
		closeDB(db)
		return nil, err
	}
	virtualHumanRepo := repository.NewVirtualHumanRepository(db)
	filedAssets := service.NewFiledAssetResolver(virtualHumanRepo)
	executor := plugin.New(plugin.Options{
		Runner:      runnerClient,
		Codes:       pluginCodeStore{repo: aiPluginRepo},
		Secrets:     aiCfgSvc,
		Assets:      assetSvc,
		Saver:       assetSvc,
		FiledAssets: filedAssets, // 真人库里备案可用的图片换成 asset://
		IPAllowed:   outboundIPPolicy(cfg),

		AllowedHosts: hualong.Hosts(), // 华龙部署只允许自己的模型网关
		UseCallerKey: userGW.UserKeyEnabled(),
	})
	localRuntime, err := service.NewLocalRuntimeService(service.LocalRuntimeDeps{
		Repo: repository.NewLocalRuntimeTaskRepository(db), Registry: aiCfgSvc, Identity: userGW,
		ExecutorFactory: func(assets provider.AssetStore, saver provider.AssetSaver) provider.Executor {
			return plugin.New(plugin.Options{
				Runner: runnerClient, Codes: pluginCodeStore{repo: aiPluginRepo}, Secrets: aiCfgSvc,
				Assets: assets, Saver: saver, IPAllowed: outboundIPPolicy(cfg),
				AllowedHosts: hualong.Hosts(), UseCallerKey: true,
			})
		},
		Options: service.LocalRuntimeOptions{AssetBaseURL: cfg.Storage.Local.BaseURL},
	})
	if err != nil {
		stopRunner(runnerStop)
		closeRedis(rdb)
		closeDB(db)
		return nil, fmt.Errorf("初始化本机内容计算通道失败: %w", err)
	}
	keepLocalRuntime := false
	defer func() {
		if !keepLocalRuntime {
			localRuntime.Close()
		}
	}()

	// 生成任务：提交 / 对账 / 取消 / 积分事务
	taskRepo := repository.NewGenerationTaskRepository(db)
	taskSvc := service.NewGenerationTaskService(service.GenerationTaskDeps{
		Repo:        taskRepo,
		Registry:    aiCfgSvc,
		Executor:    executor,
		Assets:      assetSvc,
		Broadcaster: hub,
		Config:      cfg.AI,
		Limits:      service.NewTaskLimitService(settingsSvc, userRepo), // 初始积分 / 并发上限：单用户覆盖 > 系统设置 > config
		Covers:      canvasProjectRepo,                                  // 任务成功时把第一张图写成画布封面
		Billing:     userGW,                                             // 华龙部署：用户密钥模式下费用由华龙账户结算，不走画布积分
	})

	// 短剧流水线的文本步骤用后台的 Agent 模型（经 LLM 网关直接请求渠道）与账户计价；拆解写画布与角色卡由同一事务提交。
	skillSvc := agentsvc.NewSkillService(repository.NewAgentSkillRepository(db), storeRegistry, auditRepo, agentsvc.SkillOptions{})
	dramaRepo := repository.NewDramaRepository(db)
	dramaPresetRepo := repository.NewDramaPresetRepository(db)
	// 开拍设置的题材 / 画风改由后台维护（drama_presets 表）；目录在 internal/drama 里做 60 秒缓存，
	// 后台保存后立刻失效。注入失败（表为空、查询报错）时目录自动回落编译期内置 styles.json。
	drama.SetCatalogSource(func(ctx context.Context) (drama.Catalog, error) {
		return service.LoadDramaCatalog(ctx, dramaPresetRepo)
	})
	// 预设的后台维护：题材与画风同一套增删改 / 启停 / 排序，写操作进审计；
	// 画风预览图落默认存储，公开地址走 /api/v1/drama-presets/previews/*（本地直出、私有桶现签名）
	dramaPresetSvc := service.NewDramaPresetService(service.DramaPresetDeps{
		Repo: dramaPresetRepo, Stores: storeRegistry, Audit: auditRepo,
	})
	dramaCanvasRepo := repository.NewDramaCanvasRepository(db)
	dramaCanvasSvc := service.NewDramaCanvasService(dramaCanvasRepo, hub)
	// 片段服务也管片场里的故事板：后端写短剧画布上的故事板节点，任务结束后把结果写回
	dramaSegments := service.NewDramaSegmentService(service.DramaSegmentDeps{Repo: dramaRepo, Tasks: taskSvc, Assets: assetSvc, Broadcaster: hub, Canvas: dramaCanvasRepo})
	// 短剧和环节协议层共用同一个 LLM 网关实例，渠道限流（RPS / 并发）才是对两者合计生效。
	textGateway := llmgateway.New(llmgateway.Options{IPAllowed: outboundIPPolicy(cfg), Observer: llmlog.Observer{}, AllowedHosts: hualong.Hosts()})
	var dramaPresets service.DramaPromptPresetRepo
	if cfg.Drama.PromptPresetsEnabled {
		dramaPresets = repository.NewDramaPromptPresetRepository(db)
	}
	// 本机作品的文字计算不使用旧观测器，避免提示词/正文被记录到观测表或磁盘。
	localAgent, err := service.NewLocalAgentService(service.LocalAgentDeps{
		Models: aiCfgSvc, Identity: userGW,
		Repo: repository.NewLocalRuntimeTaskRepository(db),
		Streamer: llmgateway.New(llmgateway.Options{
			IPAllowed: outboundIPPolicy(cfg), AllowedHosts: hualong.Hosts(),
		}),
	})
	if err != nil {
		stopRunner(runnerStop)
		closeRedis(rdb)
		closeDB(db)
		return nil, fmt.Errorf("初始化本机文字计算通道失败: %w", err)
	}
	keepLocalAgent := false
	defer func() {
		if !keepLocalAgent {
			localAgent.Close()
		}
	}()
	dramaSvc := service.NewDramaService(service.DramaDeps{
		Presets:     dramaPresets,
		OutboundKey: service.OutboundKeyResolver(userGW, aiCfgSvc),
		Billing:     userGW,
		Repo:        dramaRepo, Settings: dramaRepo, Skills: skillSvc, Registry: aiCfgSvc, Streamer: textGateway, Secrets: aiCfgSvc, Canvas: dramaCanvasSvc, Broadcaster: hub, Credits: settingsSvc,
		Segments: dramaSegments, CanvasAssets: canvasProjectRepo,
		Compose: videoframe.New(videoframe.Options{Timeout: 30 * time.Minute}), Assets: assetSvc, // 实际超时由合成任务按成片时长决定
		// 列表封面：资产画布里第一张生成成功的图，和画布列表一样取缩略图
		Covers: dramaRepo, CoverURL: func(key string) string { return assetSvc.FileURL(key) + "?v=thumb" },
	})
	// 片场转写用短剧服务的文本模型调用；两者互相依赖，组装完再注入。
	dramaSegments.SetAdapter(dramaSvc)
	// 「剧本改编」拆成分集规划 / 分集剧本后，修补项目快照里的旧设置（迁移 0041 只能拆提示词表，编码 id 要在这里换）。
	// 失败不阻塞启动：读取时会按旧 id 兜底拆分，下次启动再修补。
	if n, err := service.SplitAdaptPromptSettings(context.Background(), dramaRepo); err != nil {
		logger.Warn("修补短剧项目的剧本改编提示词设置失败，下次启动重试", zap.Error(err))
	} else if n > 0 {
		logger.Info("已把短剧项目的剧本改编提示词设置拆成分集规划和分集剧本", zap.Int("projects", n))
	}

	// 环节协议层（stepkit）：注册表在这里创建，业务包（营销等）在 registerSteps 里登记自己的环节；
	// 后台「环节技能」页读写绑定与试跑，业务运行环节前用 stepSvc.Resolver() 取当前生效的方法。
	stepRegistry := stepkit.NewRegistry()
	registerSteps(stepRegistry)
	stepRepo := repository.NewStepRepository(db)
	marketingRepo := repository.NewMarketingRepository(db)
	storyboardRepo := repository.NewStoryboardRepository(db)
	stepCaller := &stepkit.GatewayCaller{Streamer: textGateway, Secrets: aiCfgSvc}
	stepSvc := service.NewStepAdminService(service.StepAdminDeps{
		Registry: stepRegistry, Repo: stepRepo, Skills: skillSvc, Models: aiCfgSvc, Credits: settingsSvc, Billing: userGW, Audit: auditRepo,
		Caller: stepCaller, Stats: service.NewMarketingStats(marketingRepo, nil), // 环节失败率读营销环节运行记录
	})
	configureLocalAgentRuntime(cfg, localAgent, skillSvc, stepSvc, stepRegistry)
	// 营销工作室：四个环节按后台绑定的方法运行（Resolver），写脚本走 River，出片走现有生成任务（node_id = mkt:{脚本id}）。
	marketingSvc := service.NewMarketingService(service.MarketingDeps{
		Repo: marketingRepo, Steps: stepRegistry, Resolver: stepSvc.Resolver(), Caller: stepCaller, Models: aiCfgSvc,
		Assets: assetSvc, Tasks: taskSvc, Canvases: canvasProjectSvc, Frames: newVideoFrames(), Credits: settingsSvc, Billing: userGW, Broadcaster: hub,
	})
	// 生成任务的关联业务观察者：短剧片段和营销脚本各按节点前缀认领自己的任务；短剧画布上的故事板图片任务由片段服务认领。
	taskSvc.SetTaskObserver(service.TaskObservers{dramaSegments, marketingSvc})
	// 产物不依赖浏览器回写：任务落终态时由服务端写进画布节点，命令行与无人值守也看得到。
	taskSvc.SetCanvasNodeBackfill(service.NewCanvasNodeBackfill(canvasProjectRepo, hub))
	// 分镜表拆分镜：异步任务，提交、worker 执行和推送都在这个服务里；队列晚于它创建，入队器稍后回填到仓储
	storyboardSvc := service.NewStoryboardService(service.StoryboardDeps{
		Repo: storyboardRepo, Models: aiCfgSvc, Caller: stepCaller, Credits: settingsSvc, Billing: userGW, Broadcaster: hub,
	})

	// 配置服务反向依赖插件宿主与任务服务，所以组装完后再注入。
	aiCfgSvc.SetDryRunner(executor)
	aiCfgSvc.SetTestTaskCreator(taskSvc)

	// 画布 Agent：模型清单来自后台已发布的 agent 类型模型；会话、运行、审批在独立的 Agent 服务里，按 agent.enabled 装配平台 API 和反向代理
	agentRepo := repository.NewAgentRepository(db)
	// Agent 技能库：整包存在素材所用的对象存储里（key 前缀 agent-skills/，不会被 /files 公开路由读到：那里只认有素材记录的 key）
	agentCanvasSvc := agentsvc.NewAgentCanvasService(agentRepo, hub)
	// Agent 运行观测：工具调用逐条留存、运行摘要、用户反馈、后台只读导出。Harness 版本在创建运行时记下，改了提示词或工具后才能对比效果
	observeRepo := repository.NewAgentObserveRepository(db)
	buildSHA := version.GitCommit
	if buildSHA == "none" {
		buildSHA = "" // 没有注入构建号（本地 go run）：不记，免得把占位文字当成真实的 commit
	}
	agentSvc := agentsvc.NewAgentService(agentsvc.AgentDeps{
		Harness: agentsvc.CurrentHarness(buildSHA),
		Repo:    agentRepo, Canvas: agentCanvasSvc,
		Models: agentsvc.NewRegistryAgentModels(aiCfgSvc), Registry: aiCfgSvc, Skills: skillSvc,
		Generator: agentsvc.NewAgentGenerator(taskSvc, agentCanvasSvc, aiCfgSvc), // 批准生成后创建任务并绑定到节点
	})
	// 切换到独立 Agent 服务之前留在 Go 库里的旧运行：没有人会再推进它们，不该一直显示成进行中。幂等
	if n, err := agentRepo.InterruptActiveRuns(context.Background()); err != nil {
		stopRunner(runnerStop)
		closeRedis(rdb)
		closeDB(db)
		return nil, fmt.Errorf("恢复被中断的 Agent 运行失败：%w", err)
	} else if n > 0 {
		logger.Warn("Go 库里有旧的 Agent 运行还停在进行中，已标为中断", zap.Int64("runs", n))
	}
	// 插件与渠道管理同助手共用服务；审批写入复用原有预检、校验与版本分配。
	aiPluginSvc := service.NewAIPluginService(aiPluginRepo, aiCfgSvc, aiChannelRepo, plugin.NewPrechecker(runnerClient), aiCfgSvc)
	aiChannelSvc := service.NewAIChannelService(aiChannelRepo, aiCfgSvc, aiCfgSvc, executor, aiChannelRepo, aiCfgSvc)
	aiCfgSvc.SetVideoCatalogProvider(aiChannelSvc)
	aiCfgSvc.SetImageCatalogProvider(aiChannelSvc)
	aiCfgSvc.SetCatalogSyncStore(repository.NewAICatalogSyncRepository(db))
	aiCfgSvc.SetAuditWriter(aiChannelRepo)
	aiChannelSvc.RestrictHosts(hualong.ChannelHosts()) // 华龙部署限定：渠道地址只能是自己的网关
	// 方舟虚拟人像库：真人库和生成时的审核状态查询共用一个客户端；解析器比渠道服务先建，这里补上备案目标
	arkAssets := arkasset.New(arkasset.Options{})
	filedAssets.UseFiling(aiChannelSvc, arkAssets)
	adminAuditRepo := repository.NewAdminAssistantRepository(db)
	adminUsers := service.NewAdminUserService(userRepo, auditRepo, settingsSvc, service.WithAdminControls(service.AdminControls{
		Credits: taskRepo, // 积分调整与任务冻结 / 结算共用 LockCredit 行锁
		Users:   userSvc,  // 封禁 / 启用 / 改并发后清用户状态缓存
		Tasks:   taskSvc,  // 封禁并取消任务：复用任务服务的取消与退款流程
		Conns:   hub,      // 封禁后断开该用户全部 WebSocket
	}))
	adminUsage := service.NewAdminUsageService(repository.NewAdminUsageRepository(db))
	adminLogs := service.NewAuditLogService(auditRepo)
	management := agentsvc.AdminManagementDeps{Users: adminUsers, Register: settingsSvc, SMTP: smtpSvc, Storages: storageSvc, Processors: processorSvc, Usage: adminUsage, Logs: adminLogs, Operations: adminAuditRepo}
	adminAssistant := agentsvc.NewAdminAssistantService(agentsvc.AdminAssistantDeps{Management: &management, Models: aiConfigRepo, Writer: aiCfgSvc, Users: userRepo, Channels: aiChannelRepo, Settings: pricingSvc, Audit: adminAuditRepo, History: adminAuditRepo, Plugins: aiPluginRepo, PluginWriter: aiPluginSvc, ChannelWriter: aiChannelSvc, Checker: plugin.NewDraftChecker(runnerClient), Trials: aiCfgSvc, Attempts: adminAuditRepo})
	agentRT, err := newAgentRuntime(cfg, agentDeps{admin: adminAssistant, tasks: taskSvc, assets: assetSvc, assetLinks: assetSvc, frames: newVideoFrames(), frameStore: assetFrameStore{assetSvc}, repo: agentRepo, agent: agentSvc, canvas: agentCanvasSvc, registry: aiCfgSvc, secrets: aiCfgSvc, userGW: userGW, skills: skillSvc, drama: dramaSvc, segments: dramaSegments, toolCalls: observeRepo, modelRequests: observeRepo, ipAllowed: outboundIPPolicy(cfg), broadcaster: hub})
	if err != nil {
		stopRunner(runnerStop)
		closeRedis(rdb)
		closeDB(db)
		return nil, err
	}

	// 插件与渠道管理：aiChannelRepo 同时负责审计日志；变更后经 aiCfgSvc 刷新 Registry
	// 内置插件按 key + version 登记（在 runner 就绪之后）；失败只记日志，不阻止启动
	regCtx, regCancel := context.WithTimeout(context.Background(), time.Minute)
	registerBuiltinPlugins(regCtx, aiPluginSvc)
	regCancel()

	// 生成任务队列（River）：任务调度、并发、重试之外的实例心跳与救回都交给它；业务处理仍是 worker。
	// 入队和后台操作总是可用，是否在本实例执行任务由 ai.worker.enabled 决定（API-only 实例关闭它）。
	taskQueue, queueConn, err := newTaskQueue(cfg, db, taskSvc, executor, assetSvc, settingsSvc, dramaSvc, stepSvc, marketingSvc, storyboardSvc)
	if err != nil {
		stopRunner(runnerStop)
		closeRedis(rdb)
		closeDB(db)
		return nil, err
	}
	taskRepo.SetEnqueuer(taskQueue)       // 创建任务的事务里入队：任务、积分冻结、job 一起提交
	stepRepo.SetEnqueuer(taskQueue)       // 后台试跑与 River job 在业务事务里一并提交。
	marketingRepo.SetEnqueuer(taskQueue)  // 营销轮次与写脚本 job 在业务事务里一并提交。
	storyboardRepo.SetEnqueuer(taskQueue) // 分镜表拆分镜任务与 job 在业务事务里一并提交。
	dramaRepo.SetEnqueuer(taskQueue)      // 短剧项目、流水线任务与 River job 在业务事务里一并提交。
	riverUI, err := taskQueue.UIHandler(riverUIPrefix)
	if err != nil {
		queueConn.Close()
		stopRunner(runnerStop)
		closeRedis(rdb)
		closeDB(db)
		return nil, err
	}

	// 个人中心：头像写默认存储；改密码复用 token_version 失效机制，并断开全部 WS、给当前设备续签
	meSvc := service.NewMeService(service.MeDeps{
		Repo: userRepo, Canvases: canvasProjectRepo, Stores: storeRegistry,
		Limiter: cache.NewPasswordFailLimiter(rdb), // Redis 未启用时降级为进程内计数（单实例部署可接受）
		Users:   userSvc, Conns: hub, Tokens: userSvc,
		FileBaseURL: cfg.Storage.Local.BaseURL,
	})

	// 积分充值与支付：渠道密钥复用 AI 配置的加密存储，入账走积分账户的同一套行锁与流水；回调、补单、后台管理都在这里装配
	pay := wirePayment(db, hub, aiCfgSvc, settingsSvc, auditRepo, outboundIPPolicy(cfg))

	// 鉴权用的用户状态查询：RequireActive 与 RequireAdmin / RequireSuperAdmin 共用同一套（Redis 缓存，无 Redis 直接查库）。
	// 封禁、改角色、重置密码时由 UserService.InvalidateUser 主动删缓存，所以不再需要进程内的角色缓存
	stateLookup := func(ctx context.Context, id uint64) (*middleware.UserState, error) {
		u, err := userSvc.State(ctx, id)
		if err != nil || u == nil {
			return nil, err
		}
		return &middleware.UserState{Role: u.Role, Status: u.Status, TokenVersion: u.TokenVersion}, nil
	}
	roleLookup := func(ctx context.Context, id uint64) (string, error) {
		st, err := stateLookup(ctx, id)
		if err != nil || st == nil {
			return "", err
		}
		return st.Role, nil
	}

	// 观测服务依赖角色查询（分析令牌的签发人必须仍是管理员），所以在 roleLookup 之后装配；Agent 服务里的运行经 Remote 读取并汇总
	observeSvc := agentsvc.NewObserveService(agentsvc.ObserveDeps{
		Repo: observeRepo, Audit: auditRepo, Roles: roleLookup, Remote: AgentRemoteRunsFor(cfg.Agent),
	})

	adminQueue := service.NewQueueAdminService(repository.NewQueueRepository(db), aiChannelRepo, settingsSvc, taskQueue, auditRepo)
	management.Queue, management.Runs = adminQueue, observeSvc

	agentProxy, err := AgentProxyFor(cfg.Agent)
	if err != nil {
		stopRunner(runnerStop)
		closeRedis(rdb)
		closeDB(db)
		return nil, err
	}
	if agentProxy != nil {
		agentProxy.WithRoleLookup(roleLookup)
	}
	userHandler := handler.NewUserHandler(userSvc)
	userHandler.SetHualongSelection(service.NewHualongSelectionService(userGW, userSvc, cache.NewHualongSelectionStore(rdb), hualongCredentialSvc))
	userHandler.SetUserGateway(userGW, cache.NewHualongStateStore(rdb)) // 华龙账号（卫星授权）登录与余额
	userHandler.SetHualongCredentials(hualongCredentialSvc)

	engineHTTP := router.New(cfg.Server.Mode, cfg.JWT.Secret, router.Handlers{
		LocalRuntime:    handler.NewLocalRuntimeHandler(localRuntime),
		LocalAgent:      handler.NewLocalAgentHandler(localAgent),
		PricingSettings: handler.NewPricingSettingsHandler(pricingSvc),
		AgentProxy:      agentProxy,
		Health:          handler.NewHealthHandler(db, rdb),
		User:            userHandler,
		Me:              handler.NewMeHandler(meSvc),
		CanvasProject:   handler.NewCanvasProjectHandler(canvasProjectSvc),
		Drama:           handler.NewDramaHandler(dramaSvc),
		CanvasShare:     handler.NewCanvasShareHandler(service.NewCanvasShareService(repository.NewCanvasShareRepository(db), assetSvc, service.AgentCanvasDeliveryGuard(cfg.Agent))),
		DramaShare:      handler.NewDramaShareHandler(service.NewDramaShareService(repository.NewDramaShareRepository(db), assetSvc)),
		AdminStep:       handler.NewAdminStepHandler(stepSvc),
		AdminFormatter:  handler.NewAdminFormatterHandler(),
		Marketing:       handler.NewMarketingHandler(marketingSvc),
		DramaSegment:    handler.NewDramaSegmentHandler(dramaSegments),
		CanvasTransfer: handler.NewCanvasTransferHandler(service.NewCanvasTransferService(service.CanvasTransferDeps{
			Canvases: canvasProjectRepo, Assets: assetSvc,
			Tx: repository.NewCanvasTransferRepository(db), AppVersion: version.Version,
			Limits: canvasdoc.DefaultLimits(), // 不能留零值：零值上限会拒绝所有导入文件
			Now:    time.Now,
		})),
		CanvasOps:    handler.NewCanvasOpsHandler(canvasProjectSvc),
		Storyboard:   handler.NewStoryboardHandler(storyboardSvc),
		Conversation: handler.NewConversationHandler(service.NewConversationService(repository.NewConversationRepository(db), taskSvc)),
		AgentSkill:   agenthandler.NewSkillHandler(skillSvc),
		CLIDevice:    handler.NewCLIDeviceHandler(cliDeviceSvc),
		CLIInstall:   handler.NewCLIInstallHandler(),
		AgentObserve: agenthandler.NewAgentObserveHandler(observeSvc),
		AnalysisToken: func(ctx context.Context, plain string) (uint64, uint64, error) {
			who, err := observeSvc.AuthenticateToken(ctx, plain)
			if err != nil {
				return 0, 0, err
			}
			return who.TokenID, who.UserID, nil
		},
		GenerationTask: handler.NewGenerationTaskHandler(taskSvc),
		WS:             handler.NewWSHandler(ticketStore, hub, cfg.Server.AllowedOrigins),
		Asset:          handler.NewAssetHandler(assetSvc),
		AssetLibrary: handler.NewAssetLibraryHandler(service.NewAssetLibraryService(service.AssetLibraryDeps{
			Folders: repository.NewAssetFolderRepository(db), Items: repository.NewAssetLibraryRepository(db),
			Assets: assetRepo, Canvases: canvasProjectRepo, Views: assetSvc,
		})),
		VirtualHuman: handler.NewVirtualHumanHandler(service.NewVirtualHumanService(service.VirtualHumanDeps{
			Repo: virtualHumanRepo, Canvases: canvasProjectRepo, Assets: assetSvc, AssetRows: assetRepo, Views: assetSvc,
			Filing: aiChannelSvc, Client: arkAssets,
		})),
		Files:        handler.NewFilesHandler(assetSvc),
		AIModel:      handler.NewAIModelHandler(aiCfgSvc, userGW),
		AdminAI:      handler.NewAdminAIHandler(aiCfgSvc),
		AdminCatalog: handler.NewAdminCatalogHandler(service.NewAICatalogService(aiChannelSvc, aiPluginSvc, aiCfgSvc)),
		AdminPlugin:  handler.NewAdminPluginHandler(aiPluginSvc),
		AdminChannel: handler.NewAdminChannelHandler(aiChannelSvc, aiCfgSvc),
		AdminStats:   handler.NewAdminStatsHandler(service.NewAIStatsService(repository.NewAIStatsRepository(db), aiCfgSvc)),
		AdminQueue:   handler.NewAdminQueueHandler(adminQueue),
		// River UI 能重试和删除 job，只许仍然启用的 super_admin 打开：停用的账号即使 cookie 还没过期也立即失效
		RiverUI: handler.NewRiverUIHandler(riverUI, ticketStore, func(ctx context.Context, id uint64) (string, error) {
			st, err := stateLookup(ctx, id)
			if err != nil || st == nil || st.Status != model.UserStatusActive {
				return "", err
			}
			return st.Role, nil
		}, cfg.JWT.Secret, riverUIPrefix),
		AdminStorage:   handler.NewAdminStorageHandler(storageSvc),
		AdminImageProc: handler.NewAdminImageProcessorHandler(processorSvc),
		AdminMe:        handler.NewAdminMeHandler(roleLookup),
		AdminUser:      handler.NewAdminUserHandler(adminUsers),
		AdminUsage:     handler.NewAdminUsageHandler(adminUsage),
		AdminLogs:      handler.NewAdminLogHandler(adminLogs),
		AdminSettings:  handler.NewAdminSettingsHandler(settingsSvc, smtpSvc),
		AdminSystem:    newAdminSystemHandler(cfg, db, taskRepo, auditRepo),
		Showcase:       handler.NewShowcaseHandler(showcaseSvc),
		Announcement:   handler.NewAnnouncementHandler(announcementSvc),
		DramaPreset:    handler.NewDramaPresetHandler(dramaPresetSvc),
		Payment:        pay.user,
		AdminPayment:   pay.admin,
		AdminRole:      roleLookup,
		UserState:      stateLookup,
	})

	keepLocalRuntime = true
	keepLocalAgent = true
	return &App{
		fx:           fx.New(pricingRepo, outboundIPPolicy(cfg)),
		cfg:          cfg,
		db:           db,
		rdb:          rdb,
		hub:          hub,
		agent:        agentRT,
		skills:       skillSvc,
		taskQueue:    taskQueue,
		queueConn:    queueConn,
		runnerStop:   runnerStop,
		assets:       assetSvc,
		localRuntime: localRuntime,
		localAgent:   localAgent,
		loginLogs:    service.NewLoginLogCleaner(userRepo),
		cliDevices:   service.NewCLIDeviceCleaner(cliDeviceRepo, nil),
		observe:      observeSvc,
		payment:      pay.svc,
		server: &http.Server{
			Addr:         cfg.Server.Addr(),
			Handler:      engineHTTP,
			ReadTimeout:  cfg.Server.ReadTimeout,
			WriteTimeout: cfg.Server.WriteTimeout,
		},
	}, nil
}

type pluginCodeStore struct {
	repo *repository.AIPluginRepository
}

func (s pluginCodeStore) Code(ctx context.Context, versionID uint64, _ string) (string, error) {
	version, err := s.repo.GetVersion(ctx, versionID)
	if err != nil {
		return "", err
	}
	return version.Code, nil
}

// newPluginRunnerClient 按配置创建 runner 客户端。spawn 模式下还会拉起子进程，并返回停止函数：
// 子进程崩溃（如内存超限被杀）后由监督循环按指数退避自动重启，否则任务会一直 pending。
func newPluginRunnerClient(cfg *config.Config) (plugin.RunnerClient, func(), error) {
	r := cfg.AI.PluginRunner
	switch r.Mode {
	case "inprocess":
		return plugin.NewInProcessRunnerClient(pluginrunner.NewServer(pluginrunner.Options{
			PoolSize:       r.PoolSize,
			DefaultTimeout: r.HookTimeout,
		}).Handler()), nil, nil
	case "spawn":
		executable, err := os.Executable()
		if err != nil {
			return nil, nil, fmt.Errorf("定位 plugin-runner 可执行文件失败: %w", err)
		}
		spawn := func() (pluginrunner.Process, error) {
			cmd := exec.Command(executable, "plugin-runner",
				"--network", r.Network, "--address", r.Address,
				"--pool-size", fmt.Sprint(r.PoolSize), "--hook-timeout", r.HookTimeout.String())
			if r.MemoryLimit > 0 {
				cmd.Env = append(os.Environ(), fmt.Sprintf("GOMEMLIMIT=%dMiB", r.MemoryLimit))
			}
			if err := cmd.Start(); err != nil {
				return nil, err
			}
			return cmdProcess{cmd}, nil
		}
		first, err := spawn()
		if err != nil {
			return nil, nil, fmt.Errorf("启动 plugin-runner 失败: %w", err)
		}
		client := plugin.NewHTTPRunnerClient(r.Network, r.Address)
		wait := r.StartupWait
		if wait <= 0 {
			wait = 15 * time.Second
		}
		ctx, cancel := context.WithTimeout(context.Background(), wait)
		defer cancel()
		for {
			if err := client.Ready(ctx); err == nil {
				break
			}
			select {
			case <-ctx.Done():
				_ = first.Kill()
				_ = first.Wait()
				return nil, nil, fmt.Errorf("等待 plugin-runner 就绪超时: %w", ctx.Err())
			case <-time.After(100 * time.Millisecond):
			}
		}
		// 就绪之后交给监督循环：进程退出就重启；停止函数取消监督、杀掉当前进程并等循环结束
		superCtx, superCancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() {
			defer close(done)
			pluginrunner.Supervise(superCtx, first, pluginrunner.SupervisorOptions{
				Start: spawn,
				OnExit: func(err error, lived, delay time.Duration) {
					logger.Error("plugin-runner 进程退出，将自动重启",
						zap.Error(err), zap.Duration("lived", lived), zap.Duration("restart_in", delay))
				},
				OnStartError: func(err error, delay time.Duration) {
					logger.Error("重启 plugin-runner 失败，稍后再试", zap.Error(err), zap.Duration("retry_in", delay))
				},
			})
		}()
		return client, func() { superCancel(); <-done }, nil
	default:
		return plugin.NewHTTPRunnerClient(r.Network, r.Address), nil, nil
	}
}

// cmdProcess 把 *exec.Cmd 适配成可监督的进程。
type cmdProcess struct{ cmd *exec.Cmd }

func (p cmdProcess) Wait() error { return p.cmd.Wait() }

func (p cmdProcess) Kill() error {
	if p.cmd.Process == nil {
		return nil
	}
	return p.cmd.Process.Kill()
}

// Run 启动 HTTP 服务，ctx 取消（收到退出信号）后优雅关闭并释放资源。
func (a *App) Run(ctx context.Context) error {
	defer a.close()
	// 与现有清理和同步任务共用可取消 ticker 的生命周期，不依赖生成 worker 是否启用。
	fxCtx, fxCancel := context.WithCancel(context.Background())
	fxDone := make(chan struct{})
	go func() {
		defer close(fxDone)
		if a.fx != nil {
			a.fx.Run(fxCtx)
		}
	}()
	defer func() { fxCancel(); <-fxDone }()

	// 生成任务队列：状态全在 DB 里，重启后自然接着处理（对账会把没有 job 的任务补上）；退出时先停 HTTP 再等在途任务处理完，最后才关库
	queueCtx, queueCancel := context.WithCancel(context.Background())
	queueDone := make(chan struct{})
	go func() {
		defer close(queueDone)
		if err := a.taskQueue.Run(queueCtx); err != nil {
			logger.Error("生成任务队列异常退出", zap.Error(err))
		}
	}()
	defer func() {
		queueCancel()
		<-queueDone
	}()

	// 过期未登记的直传对象清理：和 worker 一样先于关库停止
	cleanCtx, cleanCancel := context.WithCancel(context.Background())
	cleanDone := make(chan struct{})
	go func() {
		defer close(cleanDone)
		a.cleanupUploads(cleanCtx)
	}()
	defer func() {
		cleanCancel()
		<-cleanDone
	}()

	// 登录记录清理：同样先于关库停止
	loginCtx, loginCancel := context.WithCancel(context.Background())
	loginDone := make(chan struct{})
	go func() {
		defer close(loginDone)
		a.cleanupLoginLogs(loginCtx)
	}()
	defer func() {
		loginCancel()
		<-loginDone
	}()

	// 命令行设备码清理：同样先于关库停止
	cliCtx, cliCancel := context.WithCancel(context.Background())
	cliDone := make(chan struct{})
	go func() {
		defer close(cliDone)
		a.cleanupCLIDevices(cliCtx)
	}()
	defer func() {
		cliCancel()
		<-cliDone
	}()

	// Agent 观测大字段清理：先于关库停止
	observeCtx, observeCancel := context.WithCancel(context.Background())
	observeDone := make(chan struct{})
	go func() {
		defer close(observeDone)
		a.cleanupObserve(observeCtx)
	}()
	defer func() {
		observeCancel()
		<-observeDone
	}()

	// durable 模式：把 Agent 服务里变过的运行汇总进摘要表（没有配置 Agent 服务时立即返回）：先于关库停止
	syncCtx, syncCancel := context.WithCancel(context.Background())
	syncDone := make(chan struct{})
	go func() {
		defer close(syncDone)
		a.observe.RunRemoteSync(syncCtx, observeSyncInterval)
	}()
	defer func() {
		syncCancel()
		<-syncDone
	}()

	// 技能库清理：先于关库停止
	skillCtx, skillCancel := context.WithCancel(context.Background())
	skillDone := make(chan struct{})
	go func() {
		defer close(skillDone)
		a.skills.RunSweeper(skillCtx, skillSweepInterval)
	}()
	defer func() {
		skillCancel()
		<-skillDone
	}()

	// 支付补单：先于关库停止，和其它后台任务一样
	payCtx, payCancel := context.WithCancel(context.Background())
	payDone := make(chan struct{})
	go func() {
		defer close(payDone)
		a.runPayment(payCtx)
	}()
	defer func() {
		payCancel()
		<-payDone
	}()

	if a.agent != nil {
		go a.agent.serve()
	}

	errCh := make(chan error, 1)
	go func() {
		logger.Info("http 服务已启动", zap.String("name", a.cfg.Server.Name), zap.String("addr", a.server.Addr))
		if err := a.server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
		close(errCh)
	}()

	select {
	case err := <-errCh:
		if err != nil {
			return fmt.Errorf("http server: %w", err)
		}
		return nil
	case <-ctx.Done():
	}

	logger.Info("正在关闭 http 服务")
	// http.Server.Shutdown 不会等已劫持的 WebSocket 连接，必须显式关闭 Hub，否则会一直等到超时
	a.hub.Close()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), a.cfg.Server.ShutdownTimeout)
	defer cancel()
	if err := a.server.Shutdown(shutdownCtx); err != nil {
		return fmt.Errorf("shutdown http server: %w", err)
	}
	logger.Info("http 服务已停止")
	return nil
}

// skillSweepInterval 是清理技能库垃圾（过期暂存、待删除版本）的间隔。
const skillSweepInterval = 5 * time.Minute

// uploadCleanupInterval 是清理过期直传对象的间隔；意图有效期 15 分钟，每 5 分钟扫一次足够及时。
const uploadCleanupInterval = 5 * time.Minute

// cleanupUploads 周期性删除“申请了直传却一直没登记”的对象与意图，直到 ctx 取消。
// 多实例同时跑也安全：删除不存在的对象与意图都不算错误。
func (a *App) cleanupUploads(ctx context.Context) {
	ticker := time.NewTicker(uploadCleanupInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := repository.NewCanvasShareRepository(a.db).SweepStages(ctx, a.assets.DeleteStagedObject); err != nil {
				logger.Error("回收过期画布交付对象失败", zap.Error(err))
			}
			if n, err := a.assets.CleanupUploads(ctx, 200); err != nil {
				logger.Error("清理过期直传失败", zap.Error(err))
			} else if n > 0 {
				logger.Info("已清理过期未登记的直传对象", zap.Int("count", n))
			}
		}
	}
}

// loginLogCleanupInterval 是清理过期登录记录的间隔：记录按天保留，每天扫一次足够。
const loginLogCleanupInterval = 24 * time.Hour

// loginLogCleanupMaxDelay 是启动后首次清理前的随机延迟上限：错开启动高峰，多实例同时启动时也不会同一秒一起删。
const loginLogCleanupMaxDelay = 5 * time.Minute

// cleanupLoginLogs 启动后延迟随机一小段时间清理一次，之后每天一次，直到 ctx 取消。
// 失败只记日志，下一轮会继续清；不影响服务。
func (a *App) cleanupLoginLogs(ctx context.Context) {
	delay := time.Minute + time.Duration(rand.Int64N(int64(loginLogCleanupMaxDelay-time.Minute))) //nolint:gosec // 只是错峰用的随机延迟，不需要密码学随机
	timer := time.NewTimer(delay)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			a.cleanupLoginLogsOnce(ctx)
			timer.Reset(loginLogCleanupInterval)
		}
	}
}

// cleanupLoginLogsOnce 执行一轮清理并记录结果。
func (a *App) cleanupLoginLogsOnce(ctx context.Context) {
	n, err := a.loginLogs.Cleanup(ctx)
	if err != nil {
		logger.Error("清理过期登录记录失败", zap.Error(err), zap.Int64("deleted", n))
		return
	}
	if n > 0 {
		logger.Info("已清理过期登录记录", zap.Int64("count", n))
	}
}

// cliDeviceCleanupInterval 是清理过期设备授权记录的间隔：记录只活 10 分钟，每天扫一次足够。
const cliDeviceCleanupInterval = 24 * time.Hour

// cleanupCLIDevices 启动后延迟随机一小段时间清理一次，之后每天一次，直到 ctx 取消。
// 失败只记日志，下一轮会继续清；不影响服务。
func (a *App) cleanupCLIDevices(ctx context.Context) {
	delay := time.Minute + time.Duration(rand.Int64N(int64(loginLogCleanupMaxDelay-time.Minute))) //nolint:gosec // 只是错峰用的随机延迟，不需要密码学随机
	timer := time.NewTimer(delay)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			n, err := a.cliDevices.Cleanup(ctx)
			if err != nil {
				logger.Error("清理过期命令行设备码失败", zap.Error(err))
			} else if n > 0 {
				logger.Info("已清理过期命令行设备码", zap.Int64("count", n))
			}
			timer.Reset(cliDeviceCleanupInterval)
		}
	}
}

// observeSyncInterval 是汇总 Agent 服务里变过的运行的间隔：后台运行记录比运行结束晚几秒出现，可以接受。
const observeSyncInterval = 10 * time.Second

// observeCleanupInterval 是清理过期观测大字段的间隔：按天保留，每天扫一次足够。
const observeCleanupInterval = 24 * time.Hour

// cleanupObserve 启动后延迟随机一小段时间清理一次，之后每天一次，直到 ctx 取消。
// 工具调用的参数和结果、运行摘要里的 runtime_tail 保留 30 天，模型请求体只保留 7 天；失败只记日志，下一轮会继续，不影响服务。
func (a *App) cleanupObserve(ctx context.Context) {
	delay := time.Minute + time.Duration(rand.Int64N(int64(loginLogCleanupMaxDelay-time.Minute))) //nolint:gosec // 只是错峰用的随机延迟，不需要密码学随机
	timer := time.NewTimer(delay)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			tools, digests, err := a.observe.PurgeExpired(ctx)
			if err != nil {
				logger.Error("清理过期的 Agent 观测数据失败", zap.Error(err))
			} else if tools > 0 || digests > 0 {
				logger.Info("已清理过期的 Agent 观测数据", zap.Int64("tool_calls", tools), zap.Int64("digests", digests))
			}
			bodies, err := a.observe.PurgeExpiredRequestBodies(ctx)
			if err != nil {
				logger.Error("清理过期的 Agent 模型请求体失败", zap.Error(err))
			} else if bodies > 0 {
				logger.Info("已清理过期的 Agent 模型请求体", zap.Int64("bodies", bodies))
			}
			timer.Reset(observeCleanupInterval)
		}
	}
}

func (a *App) close() {
	if a.localAgent != nil {
		a.localAgent.Close()
	}
	if a.localRuntime != nil {
		a.localRuntime.Close()
	}
	// 画布 Agent 的进程要先于关库停：它们退出后的状态修正（标为中断）还要写库
	if a.agent != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		a.agent.stop(ctx)
		cancel()
	}
	if a.runnerStop != nil {
		a.runnerStop()
	}
	if a.queueConn != nil {
		a.queueConn.Close()
	}
	if a.rdb != nil {
		if err := a.rdb.Close(); err != nil {
			logger.Warn("关闭 redis 失败", zap.Error(err))
		}
	}
	closeDB(a.db)
}

func closeRedis(rdb *redis.Client) {
	if rdb != nil {
		_ = rdb.Close()
	}
}

func closeDB(db *gorm.DB) {
	sqlDB, err := db.DB()
	if err != nil {
		return
	}
	if err := sqlDB.Close(); err != nil {
		logger.Warn("数据库关闭失败", zap.Error(err))
	}
}

// newAdminSystemHandler 组装版本面板：检查新版本、迁移状态、一键升级。
// 没配置 updater token 时不创建 updater 客户端，升级面板显示「未启用」和手动升级步骤。
func newAdminSystemHandler(cfg *config.Config, db *gorm.DB, tasks *repository.GenerationTaskRepository, audit *repository.AdminAuditRepository) *handler.AdminSystemHandler {
	migrations := repository.NewMigrationStatusRepository(db)
	updates := service.NewSystemUpdateService(service.SystemUpdateOptions{
		CurrentVersion: version.Version,
		CheckEnabled:   cfg.Update.CheckEnabled,
		Releases:       release.NewGitHubClient(cfg.Update.Repo, release.Options{UserAgent: "video-canvas/" + version.Version}),
		Migrations:     migrations,
	})
	opts := service.SystemUpgradeOptions{
		CurrentVersion: version.Version,
		Tasks:          tasks,
		Checker:        updates,
		Migrations:     migrations,
		Audit:          audit,
	}
	// 不能把 nil 的 *updater.Client 赋给接口：那样接口不为 nil，service 会以为启用了
	if cfg.Update.UpdaterToken != "" {
		opts.Updater = updater.NewClient("unix", cfg.Update.UpdaterSocket, cfg.Update.UpdaterToken)
	}
	return handler.NewAdminSystemHandler(updates, service.NewSystemUpgradeService(opts))
}

// bootstrapStorage 在启动时准备存储配置，必须在任何素材读写之前完成：
//  1. 升级前用环境变量配置了 S3 的部署，先把它导入为后台存储，旧素材才能继续从对象存储读取；
//  2. 确保内置的本地磁盘存储存在（全新部署的默认存储），并把还没记录存储的旧素材回填给它。
//
// 失败会让启动中止：没有默认存储，所有上传都会失败，不如启动时就报清楚。
func bootstrapStorage(db *gorm.DB, svc *service.StorageConfigService, cfg config.Storage) error {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	if cfg.Driver == "s3" {
		if _, err := svc.ImportLegacyS3(ctx, cfg); err != nil {
			return fmt.Errorf("导入旧版 S3 存储配置失败: %w", err)
		}
	}
	if _, err := repository.EnsureBuiltinStorage(ctx, db); err != nil {
		return err
	}
	return nil
}

// stopRunner 停掉 plugin-runner 的监督；非 spawn 模式没有它。
func stopRunner(stop func()) {
	if stop != nil {
		stop()
	}
}

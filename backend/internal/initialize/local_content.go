package initialize

import (
	"context"
	"fmt"

	"video-canvas/internal/config"
	"video-canvas/internal/service"
	agentsvc "video-canvas/internal/service/agent"
	"video-canvas/internal/stepkit"
)

// configureLocalAgentRuntime 为无落盘计算装配只读技能、联网和生效方法解析。
func configureLocalAgentRuntime(
	cfg *config.Config,
	localAgent *service.LocalAgentService,
	skills *agentsvc.SkillService,
	steps *service.StepAdminService,
	registry *stepkit.Registry,
) {
	web, _ := AgentWebAccess(cfg.Agent, outboundIPPolicy(cfg))
	resolver := steps.Resolver()
	localAgent.SetReadonlyTools(service.LocalAgentReadonlyTools{
		Web:         web,
		SkillMethod: skills.LoadMethod,
		SkillSearch: func(ctx context.Context, query string) (any, error) {
			return skills.Search(ctx, query)
		},
		SkillRead: func(ctx context.Context, name, file string) (any, error) {
			if file == "" {
				return skills.ReadSkill(ctx, name, 0)
			}
			content, skill, err := skills.ReadSkillFile(ctx, name, file, 0)
			if err != nil {
				return nil, err
			}
			return map[string]any{"file": content, "skill": skill}, nil
		},
		ResolveStepMethod: func(ctx context.Context, key string) (stepkit.Method, error) {
			step, ok := registry.Get(key)
			if !ok {
				return stepkit.Method{}, fmt.Errorf("未知环节：%s", key)
			}
			return resolver.Method(ctx, step)
		},
	})
}

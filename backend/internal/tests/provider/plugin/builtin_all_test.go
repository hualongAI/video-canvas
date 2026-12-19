package plugin_test

import (
	"context"
	"regexp"
	"testing"

	"video-canvas/internal/provider/plugin"
	"video-canvas/internal/provider/pluginmeta"
	"video-canvas/internal/provider/pluginrunner"
	"video-canvas/plugins"
)

var builtinSemver = regexp.MustCompile(`^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$`)

// 全部内置插件都能通过 runner 预检：key + version 不重复（同一个 key 可随发版保留多个内置版本）、
// 版本号是合法 semver（内置插件不走自动调版本，写错启动登记会报错）、每个插件只管一种类型。
func TestAllBuiltinPluginsPassPrecheck(t *testing.T) {
	sources, err := plugins.Builtin()
	if err != nil || len(sources) == 0 {
		t.Fatalf("读取内置插件失败：%v", err)
	}
	runner := plugin.NewInProcessRunnerClient(pluginrunner.NewServer(pluginrunner.Options{}).Handler())
	seenVersions := map[string]bool{}
	seenKeys := map[string]bool{}
	for _, src := range sources {
		pre, err := runner.Precheck(context.Background(), string(src))
		if err != nil || !pre.OK {
			t.Fatalf("内置插件预检没有通过：%+v %v", pre.Issues, err)
		}
		meta, err := pluginmeta.Parse(pre.Meta)
		if err != nil {
			t.Fatal(err)
		}
		id := meta.Key + "@" + meta.Version
		if seenVersions[id] {
			t.Fatalf("内置插件版本重复：%s", id)
		}
		seenVersions[id] = true
		seenKeys[meta.Key] = true
		if len(meta.Endpoints) != 1 {
			t.Fatalf("内置插件 %s 应只支持一种类型，实际 %v", meta.Key, meta.Endpoints)
		}
		if !builtinSemver.MatchString(meta.Version) {
			t.Fatalf("内置插件 %s 的版本号不是合法 semver：%q", meta.Key, meta.Version)
		}
		// 模型弹窗的协议列表要显示厂商和请求路径。
		if meta.Vendor == "" {
			t.Fatalf("内置插件 %s 应声明 vendor：version=%q vendor=%q", meta.Key, meta.Version, meta.Vendor)
		}
		for kind, ep := range meta.Endpoints {
			if ep.Method == "" || ep.Path == "" {
				t.Fatalf("内置插件 %s 的 %s endpoint 应声明展示用的 method 与 path：%+v", meta.Key, kind, ep)
			}
		}
	}
	// 华龙部署只保留 OpenAI 兼容的内置插件（其余厂商直连已删），保留最低数量校验。
	if len(seenKeys) < 4 {
		t.Fatalf("内置插件 key 应有 4 个以上，实际 %d：%v", len(seenKeys), seenKeys)
	}
}

// Package hualong 华龙部署定制：本系统唯一的出网目标域名白名单。
// 所有模型 / 生图 / 视频请求只允许发往华龙自己的网关；三处接入点：
// plugin 执行器（渠道生成请求）、llmgateway（文本模型代理）、渠道保存校验（checkBaseURL）。
// 白名单为空（nil / 空切片）表示不限域名，仅测试环境使用；生产由 initialize 注入。
package hualong

import "video-canvas/internal/provider/modelcfg"

// hosts 是允许的出网主机。精确匹配；要放行子域用 "*.example.com" 语法（见 modelcfg.MatchHost）。
var hosts = []string{
	"api.hualong-ai.com", // 华龙主 API（新域）
	"api.hualong.online", // 华龙主 API（老域）
}

// Hosts 返回白名单副本。
func Hosts() []string { return append([]string(nil), hosts...) }

// Allowed 判断 host 是否在白名单内。
func Allowed(host string) bool { return modelcfg.MatchHost(hosts, host) }

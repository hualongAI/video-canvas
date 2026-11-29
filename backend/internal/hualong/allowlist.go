// Package hualong 华龙部署定制：本系统唯一的出网目标域名白名单。
// 所有模型 / 生图 / 视频请求只允许发往华龙自己的网关；三处接入点：
// plugin 执行器（渠道生成请求）、llmgateway（文本模型代理）、渠道保存校验（checkBaseURL）。
// 白名单为空（nil / 空切片）表示不限域名，仅测试环境使用；生产由 initialize 注入。
package hualong

import "video-canvas/internal/provider/modelcfg"

// hosts 是允许的出网主机（插件请求 + 结果下载）。精确匹配；要放行子域用 "*.example.com" 语法（见 modelcfg.MatchHost）。
var hosts = []string{
	"api.hualong-ai.com", // 华龙主 API（新域）
	"api.hualong.online", // 华龙主 API（老域）
	"*.volces.com",       // 火山 Ark CDN：Seedance 视频取片是网关透传的成品直链（content.video_url）
	"www.aicost.me",      // 生图分组 25 上游（api.mlai.store）的成品图直链：网关未开启结果转存时原样透传的 URL
}

// channelHosts 是渠道 base_url 允许的域名（比出网清单窄：渠道只能指向自己的网关，CDN 域不能当渠道）。
var channelHosts = []string{
	"api.hualong-ai.com",
	"api.hualong.online",
}

// Hosts 返回出网白名单副本。
func Hosts() []string { return append([]string(nil), hosts...) }

// ChannelHosts 返回渠道地址白名单副本。
func ChannelHosts() []string { return append([]string(nil), channelHosts...) }

// Allowed 判断 host 是否在出网白名单内。
func Allowed(host string) bool { return modelcfg.MatchHost(hosts, host) }

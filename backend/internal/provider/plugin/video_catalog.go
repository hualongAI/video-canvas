package plugin

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"

	"video-canvas/internal/provider"
)

type catalogFetchSpec struct {
	resource  string
	label     string
	maxBytes  int
	maxModels int
}

// ListVideoCatalog 实现 provider.ModelLister：GET {base_url}/v1/video-models。
// 请求、限流、SSRF 防护、渠道自定义头和鉴权与普通模型拉取一致；错误信息不回显响应原文和 Key。
func (e *Executor) ListVideoCatalog(ctx context.Context, ch provider.ChannelSnapshot, apiKey string) (*provider.VideoCatalog, error) {
	spec := catalogFetchSpec{
		resource: "video-models", label: "视频模型",
		maxBytes: provider.MaxVideoCatalogBytes, maxModels: provider.MaxVideoCatalogModels,
	}
	body, err := e.fetchCatalog(ctx, ch, apiKey, spec)
	if err != nil {
		return nil, err
	}
	var catalog provider.VideoCatalog
	if err := decodeCatalogJSON(body, &catalog); err != nil || catalog.Models == nil {
		return nil, &provider.PullError{Reason: provider.PullFormat, Message: "上游返回的不是视频模型目录（缺少 data 数组）"}
	}
	if len(catalog.Models) > spec.maxModels {
		return nil, &provider.PullError{Reason: provider.PullTooLarge,
			Message: fmt.Sprintf("上游返回了 %d 个视频模型，超过上限 %d", len(catalog.Models), spec.maxModels)}
	}
	return &catalog, nil
}

// fetchCatalog 统一请求、限流、鉴权、脱敏与响应体大小限制；resource 决定 /video-models 或 /image-models。
func (e *Executor) fetchCatalog(ctx context.Context, ch provider.ChannelSnapshot, apiKey string, spec catalogFetchSpec) ([]byte, error) {
	target, err := catalogURL(ch.BaseURL, spec.resource)
	if err != nil {
		return nil, &provider.PullError{Reason: provider.PullUnreachable, Message: "渠道的 Base URL 不合法"}
	}
	release, err := e.limit(ctx, ch)
	if err != nil {
		return nil, &provider.PullError{Reason: provider.PullUnreachable, Message: "渠道请求过于频繁，请稍后重试"}
	}
	defer release()
	ctx, cancel := context.WithTimeout(ctx, pullModelsTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, &provider.PullError{Reason: provider.PullUnreachable, Message: "渠道的 Base URL 不合法"}
	}
	redact := catalogRedactor(target, apiKey)
	req.Header.Set("User-Agent", defaultUserAgent)
	req.Header.Set("Accept", "application/json")
	for k, v := range ch.Headers {
		req.Header.Set(k, v)
	}
	req.Header.Set("Authorization", "Bearer "+apiKey)
	resp, err := e.client().Do(req)
	if err != nil {
		return nil, pullTransportError(err, target, redact)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return nil, &provider.PullError{Reason: provider.PullUnauthorized, Status: resp.StatusCode,
			Message: fmt.Sprintf("上游拒绝了%s目录请求（HTTP %d），请检查 API Key 是否有效、有无权限", spec.label, resp.StatusCode)}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, &provider.PullError{Reason: provider.PullStatus, Status: resp.StatusCode,
			Message: fmt.Sprintf("上游%s目录返回 HTTP %d", spec.label, resp.StatusCode)}
	}
	return readCatalogBody(resp.Body, spec)
}

// readCatalogBody 读取目录响应体并限制大小；超过上限直接返回脱敏后的过大错误。
func readCatalogBody(body io.Reader, spec catalogFetchSpec) ([]byte, error) {
	raw, err := io.ReadAll(io.LimitReader(body, int64(spec.maxBytes)+1))
	if err != nil {
		return nil, &provider.PullError{Reason: provider.PullUnreachable, Message: "读取上游" + spec.label + "目录失败"}
	}
	if len(raw) > spec.maxBytes {
		return nil, &provider.PullError{Reason: provider.PullTooLarge, Message: "上游返回的" + spec.label + "目录过大"}
	}
	return raw, nil
}

// decodeCatalogJSON 解析目录 JSON 并保留数字原文。
func decodeCatalogJSON(body []byte, dst any) error {
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	// 未来新增能力字段必须显式适配，不能静默丢弃；未知字段按目录格式错误 fail-closed。
	dec.DisallowUnknownFields()
	return dec.Decode(dst)
}

// catalogRedactor 去掉传输层错误里可能出现的渠道 Key、完整目标 URL 以及 base_url 自带凭据。
func catalogRedactor(target, apiKey string) func(string) string {
	userinfo := ""
	password := ""
	cleanTarget := target
	path := ""
	if u, err := url.Parse(target); err == nil {
		if u.Scheme != "" && u.Host != "" {
			cleanTarget = u.Scheme + "://" + u.Host
		}
		if u.User != nil {
			userinfo = u.User.String()
			password, _ = u.User.Password()
		}
		if u.Path != "" && u.Path != "/" {
			path = u.Path
		}
	}
	return func(s string) string {
		if target != "" {
			s = strings.ReplaceAll(s, target, cleanTarget)
		}
		if path != "" {
			s = strings.ReplaceAll(s, path, "/***")
		}
		if apiKey != "" {
			s = strings.ReplaceAll(s, apiKey, "***")
		}
		if userinfo != "" {
			s = strings.ReplaceAll(s, userinfo, "***")
		}
		if password != "" {
			s = strings.ReplaceAll(s, password, "***")
		}
		return s
	}
}

// catalogURL 由 base_url 拼出目录地址；base_url 末段已是版本号时只补资源名。
func catalogURL(base, resource string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(base))
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return "", fmt.Errorf("invalid base_url")
	}
	p := strings.TrimRight(u.Path, "/")
	if versionSegmentRe.MatchString(p) {
		u.Path = p + "/" + resource
	} else {
		u.Path = p + "/v1/" + resource
	}
	u.RawQuery, u.Fragment = "", ""
	return u.String(), nil
}

package plugin_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"video-canvas/internal/model"
	"video-canvas/internal/provider"
)

// mimeAssets 保留素材库中的类型和原始文件名，复现用户上传参考图的链路。
type mimeAssets struct {
	*fakeAssets
	metadata map[uint64]model.Asset
}

func (f *mimeAssets) Get(ctx context.Context, userID, id uint64) (*model.Asset, error) {
	a, err := f.fakeAssets.Get(ctx, userID, id)
	if err != nil {
		return nil, err
	}
	a.MimeType, a.FileName = f.metadata[id].MimeType, f.metadata[id].FileName
	return a, nil
}

func (f *mimeAssets) Open(ctx context.Context, userID, id uint64) (*provider.AssetFile, error) {
	a, err := f.Get(ctx, userID, id)
	if err != nil {
		return nil, err
	}
	return &provider.AssetFile{Asset: a, Body: io.NopCloser(bytes.NewReader(f.files[id]))}, nil
}

func TestOpenAIImageEditsPreservesFileMetadata(t *testing.T) {
	webp, err := base64.StdEncoding.DecodeString("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA")
	if err != nil {
		t.Fatal(err)
	}
	assets := &mimeAssets{
		fakeAssets: &fakeAssets{userID: 9, files: map[uint64][]byte{
			1: realImage(t, "png"), 2: realImage(t, "jpeg"), 3: webp, 4: realImage(t, "png"),
		}},
		metadata: map[uint64]model.Asset{
			1: {MimeType: "image/png", FileName: "参考 \"一\".png"},
			2: {MimeType: "image/jpeg", FileName: "photo.jpg"},
			3: {MimeType: "image/webp", FileName: "photo.webp"},
			4: {MimeType: "image/png", FileName: "mask.png"},
		},
	}
	env := newOpenAIImageEnvForAssets(t, false, assets)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/images/edits" {
			t.Errorf("应走图片编辑接口，实际为 %s", r.URL.Path)
		}
		if !checkImageMultipart(t, r, assets, map[string][]uint64{"image[]": {1, 2, 3}, "mask": {4}}) {
			http.Error(w, `{"error":{"code":"IMAGE_INPUTS_INVALID","message":"图片临时素材信息无效"}}`, http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, openaiimageOK)
	}))
	defer srv.Close()
	sub, err := env.exec.Submit(context.Background(), env.snapshotWithCaps(srv.URL, "gpt-image-2.5-free", openaiimageAdvancedCaps()), provider.SubmitInput{
		Task:  provider.TaskRef{ID: 2, UserID: 9},
		Input: map[string]any{"prompt": "更换背景", "op": "i2i", "images": []uint64{1, 2, 3}, "mask": uint64(4)},
	})
	if err != nil || sub == nil || sub.Immediate == nil || sub.Immediate.Status != provider.StatusSucceeded {
		t.Fatalf("保留参考图类型后应通过严格上游校验：%+v %v", sub, err)
	}
}

// checkImageMultipart 模拟严格的上游：逐个检查图片与遮罩的类型、名称和原始字节。
func checkImageMultipart(t *testing.T, r *http.Request, assets *mimeAssets, fields map[string][]uint64) bool {
	t.Helper()
	if err := r.ParseMultipartForm(1 << 20); err != nil {
		t.Errorf("解析参考图表单失败：%v", err)
		return false
	}
	defer func() {
		if err := r.MultipartForm.RemoveAll(); err != nil {
			t.Errorf("清理参考图表单失败：%v", err)
		}
	}()
	ok := true
	for field, ids := range fields {
		files := r.MultipartForm.File[field]
		if len(files) != len(ids) {
			t.Errorf("%s 文件数量 = %d，期望 %d", field, len(files), len(ids))
			ok = false
			continue
		}
		for i, id := range ids {
			fh, want := files[i], assets.metadata[id]
			if fh.Header.Get("Content-Type") != want.MimeType || fh.Filename != want.FileName {
				t.Errorf("%s[%d] 类型/文件名 = %q / %q，期望 %q / %q",
					field, i, fh.Header.Get("Content-Type"), fh.Filename, want.MimeType, want.FileName)
				ok = false
			}
			body, err := fh.Open()
			if err != nil {
				t.Errorf("打开参考图失败：%v", err)
				ok = false
				continue
			}
			raw, err := io.ReadAll(body)
			_ = body.Close()
			if err != nil || !bytes.Equal(raw, assets.files[id]) {
				t.Errorf("%s[%d] 参考图内容被改变：%v", field, i, err)
				ok = false
			}
		}
	}
	return ok
}

func TestOpenAIImageEditsNormalizesFileMIME(t *testing.T) {
	for _, tc := range []struct{ name, mime, want string }{
		{"规范化大小写", "IMAGE/PNG", "image/png"},
		{"缺失类型", "", "application/octet-stream"},
		{"不合法类型", "not a mime", "application/octet-stream"},
		{"缺少子类型", "image", "application/octet-stream"},
		{"阻止头部注入", "image/png\r\nX-Injected: yes", "application/octet-stream"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			assets := &mimeAssets{
				fakeAssets: &fakeAssets{userID: 9, files: map[uint64][]byte{1: realImage(t, "png")}},
				metadata:   map[uint64]model.Asset{1: {MimeType: tc.mime}},
			}
			env := newOpenAIImageEnvForAssets(t, false, assets)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				expected := &mimeAssets{fakeAssets: assets.fakeAssets, metadata: map[uint64]model.Asset{
					1: {MimeType: tc.want, FileName: "upload"},
				}}
				if !checkImageMultipart(t, r, expected, map[string][]uint64{"image[]": {1}}) {
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				if r.MultipartForm.File["image[]"][0].Header.Get("X-Injected") != "" {
					t.Error("素材类型不应注入额外的文件头")
				}
				_, _ = io.WriteString(w, openaiimageOK)
			}))
			defer srv.Close()
			sub, err := env.submit(t, srv.URL, "gpt-image-2.5-free", map[string]any{
				"prompt": "更换背景", "op": "i2i", "images": []uint64{1},
			})
			if err != nil || sub == nil || sub.Immediate == nil || sub.Immediate.Status != provider.StatusSucceeded {
				t.Fatalf("类型归一化后应完成上传：%+v %v", sub, err)
			}
		})
	}
}

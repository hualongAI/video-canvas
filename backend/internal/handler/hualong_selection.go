package handler

import (
	"encoding/json"
	"io"
	"net/http"

	"github.com/gin-gonic/gin"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/pkg/response"
	"video-canvas/internal/service"
)

const hualongSelectionCookie = "__Host-hualong_selection"

// SetHualongSelection 注入待选服务，依赖在初始化层组装。
func (h *UserHandler) SetHualongSelection(selection *service.HualongSelectionService) {
	h.selection = selection
}

// HualongSelection 获取当前浏览器的待选身份和脱敏 Key 选项。
func (h *UserHandler) HualongSelection(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	if h.selection == nil {
		response.Fail(c, errcode.ErrHualongSelectionExpired)
		return
	}
	view, err := h.selection.Read(c.Request.Context(), selectionID(c))
	if err != nil {
		response.Fail(c, err)
		return
	}
	response.OK(c, view)
}

// HualongSelectionComplete 确认一个 Key 或分组，成功后签画布会话并清除待选 Cookie。
func (h *UserHandler) HualongSelectionComplete(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	if h.selection == nil {
		response.Fail(c, errcode.ErrHualongSelectionExpired)
		return
	}
	var choice model.HualongKeyChoice
	decoder := json.NewDecoder(io.LimitReader(c.Request.Body, 4097))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&choice) != nil || decoder.Decode(new(any)) != io.EOF {
		response.Fail(c, errcode.ErrInvalidParams)
		return
	}
	view, err := h.selection.Complete(c.Request.Context(), selectionID(c), choice, clientMeta(c))
	if err != nil {
		response.Fail(c, err)
		return
	}
	http.SetCookie(c.Writer, &http.Cookie{Name: hualongSelectionCookie, Path: "/", MaxAge: -1, HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode})
	response.OK(c, view)
}

// selectionID 只接受浏览器 Cookie，不能由响应或请求 JSON 暴露和传递待选凭据。
func selectionID(c *gin.Context) string {
	cookie, err := c.Request.Cookie(hualongSelectionCookie)
	if err != nil {
		return ""
	}
	return cookie.Value
}

package service

// ExternalBilling 用户密钥模式下，所有用户模型请求都用用户自己的华龙密钥出网，费用由华龙账户结算。
// 它让 *UserGatewayService 满足 BillingMode，供生成、短剧、营销、环节与 Agent 各链路判断是否跳过画布积分。
func (s *UserGatewayService) ExternalBilling() bool { return s.UserKeyEnabled() }

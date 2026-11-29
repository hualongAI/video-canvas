package service

// BillingMode 告诉各计费链路：用户模型调用的费用是否已经由外部账户（华龙中转站）结算。
// 为 true 时画布不再做积分预检、冻结、结算与退款，只保留任务幂等、并发上限与调用记录；
// 未注入（nil）或为 false 时沿用画布积分。
type BillingMode interface {
	ExternalBilling() bool
}

// externalBilling 判断当前是否外部计费；未注入视为否。
func externalBilling(b BillingMode) bool { return b != nil && b.ExternalBilling() }

/* SPDX-License-Identifier: Apache-2.0 */
/**
 * The console strings mirrored by the design mockup.
 *
 * Keys are the exact English source strings the mockup uses. The SPA itself
 * translates stable `console.*` keys from `@aifudogs/gateway-i18n`; this
 * dictionary exists only for `scripts/sync-console-mockup.ts`.
 */
export const ZH_STRINGS: Readonly<Record<string, string>> = {
  /* Shell: rail groups, section label and screen titles. */
  'Observe': '观测',
  'Govern': '治理',
  'Serve': '服务',
  'System': '系统',
  'Console sections': '控制台栏目',
  'Overview': '概览',
  'Guardrail decisions': '护栏决策',
  'Change credential': '修改凭据',
  'Audit': '审计',
  'Organization': '组织',
  'API Keys': 'API 密钥',
  'Budgets': '预算',
  'Content safety': '内容安全',
  'Routing': '路由',
  'Virtual models': '虚拟模型',
  'Pricing': '定价',
  'Cache': '缓存',
  'Spend': '支出',
  'User management': '用户管理',
  'Plugins': '插件',
  'Settings': '设置',

  /* Page header. */
  'delegated scope': '委派范围',
  'A delegated admin\'s authority is the deepest grant it holds. Every listing is narrowed to this subtree.':
    '委派管理员的权限以其拥有的最深授权为准；所有列表都限定在该子树内。',

  /* Settings: section titles and footers. */
  'Deploy environment': '部署环境',
  'Deployment': '部署',
  'Session': '会话',
  'Localization': '本地化',
  'JSON config': 'JSON 配置',
  'Copy': '复制',
  'Configuration copied': '配置已复制',
  'The configuration could not be copied': '配置复制失败',
  'provider credentials are redacted by the server · values come from the control plane':
    '提供方凭据由服务端脱敏 · 数值来自控制面',
  'the session response is the authority oracle for what the shell shows':
    '会话响应是外壳显示内容的权威来源',
  'resolved from gateway.config.yaml; edit the file and restart to change':
    '由 gateway.config.yaml 解析；修改文件后重启生效',
  'a provider key is replaced with a marker, never sent to the browser':
    '提供方密钥会以标记替代，绝不会发送到浏览器',

  /* Settings: definition-list labels and control text. */
  'Version': '版本',
  'Host': '主机',
  'Port': '端口',
  'Control database': '控制面数据库',
  'Data directory': '数据目录',
  'Tokenizer': '分词器',
  'Subject': '主体',
  'Principal type': '主体类型',
  'Roles': '角色',
  'Effective scope': '有效范围',
  'Capabilities': '能力',
  'bootstrap admin': '引导管理员',
  'UI language': '界面语言',
  'Timezone': '时区',
  'Currency': '货币',
  'Reading the configuration…': '正在读取配置…',
}


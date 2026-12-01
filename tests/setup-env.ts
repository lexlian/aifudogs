// SPDX-License-Identifier: Apache-2.0
/**
 * Tests assert the English message catalogue. The host locale (for example
 * `LANG=zh_CN.UTF-8`) must not change what a CLI assertion sees; suites that
 * exercise another locale set AIFUDOGS_LOCALE themselves.
 */
process.env.AIFUDOGS_LOCALE ||= 'en'

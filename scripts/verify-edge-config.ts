// SPDX-License-Identifier: Apache-2.0
/**
 * The edge-configuration lint.
 *
 * A manifest that forgets `proxy_buffering off` passes every unit test and
 * still destroys streaming in production. This gate reads the shipped
 * reference files and fails when one of the three required settings is
 * missing or wrong.
 */

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')

/** The minimum read timeout, in seconds. */
const MIN_READ_TIMEOUT_SECONDS = 300

const violations: string[] = []

/** Parse a duration like `86400s` or `300` into seconds. */
function seconds(value: string): number | undefined {
  const match = /^(\d+)(s|m|h)?$/.exec(value.trim())
  if (match === null) return undefined
  const amount = Number(match[1])
  const unit = match[2]
  return unit === 'm' ? amount * 60 : unit === 'h' ? amount * 3600 : amount
}

/** Lint the NGINX reference configuration. */
function lintNginx(): void {
  const text = readFileSync(join(root, 'deploy/nginx.conf'), 'utf8')
  if (!/^\s*least_conn\s*;/m.test(text)) violations.push('deploy/nginx.conf: missing least_conn')
  if (!/^\s*proxy_buffering\s+off\s*;/m.test(text)) violations.push('deploy/nginx.conf: missing proxy_buffering off')
  if (!/^\s*gzip\s+off\s*;/m.test(text)) violations.push('deploy/nginx.conf: missing gzip off')
  const timeout = /^\s*proxy_read_timeout\s+(\S+)\s*;/m.exec(text)
  if (timeout === null) {
    violations.push('deploy/nginx.conf: missing proxy_read_timeout')
  } else {
    const value = seconds(timeout[1]!)
    if (value === undefined || value < MIN_READ_TIMEOUT_SECONDS) {
      violations.push(`deploy/nginx.conf: proxy_read_timeout ${timeout[1]} is below ${MIN_READ_TIMEOUT_SECONDS}s`)
    }
  }
  if (/\bround_robin\b/i.test(text)) violations.push('deploy/nginx.conf: round_robin is wrong for long-lived streams')
}

/** Lint the Kubernetes reference manifests. */
function lintKubernetes(): void {
  const text = readFileSync(join(root, 'deploy/k8s/gateway.yaml'), 'utf8')
  if (!/proxy-buffering:\s*"off"/.test(text)) violations.push('deploy/k8s/gateway.yaml: missing proxy-buffering "off"')
  if (!/least_conn\s*;/.test(text)) violations.push('deploy/k8s/gateway.yaml: missing least_conn in the upstream ConfigMap')
  const timeout = /proxy-read-timeout:\s*"([^"]+)"/.exec(text)
  if (timeout === null) {
    violations.push('deploy/k8s/gateway.yaml: missing proxy-read-timeout')
  } else {
    const value = seconds(timeout[1]!)
    if (value === undefined || value < MIN_READ_TIMEOUT_SECONDS) {
      violations.push(`deploy/k8s/gateway.yaml: proxy-read-timeout ${timeout[1]} is below ${MIN_READ_TIMEOUT_SECONDS}s`)
    }
  }
  if (/proxy-buffering:\s*"on"/.test(text)) violations.push('deploy/k8s/gateway.yaml: proxy-buffering must be off')

  // A rolling deploy is the drain's other half. The pod must leave
  // the endpoints before its connections close, and the grace period must
  // outlast the gateway's own drain window.
  if (!/strategy:\s*\n\s*type:\s*RollingUpdate/.test(text)) {
    violations.push('deploy/k8s/gateway.yaml: missing a RollingUpdate strategy')
  }
  if (!/maxUnavailable:\s*0/.test(text)) {
    violations.push('deploy/k8s/gateway.yaml: maxUnavailable must be 0')
  }
  if (!/maxSurge:\s*1/.test(text)) {
    violations.push('deploy/k8s/gateway.yaml: maxSurge must be 1')
  }
  const grace = /terminationGracePeriodSeconds:\s*(\d+)/.exec(text)
  if (grace === null) {
    violations.push('deploy/k8s/gateway.yaml: missing terminationGracePeriodSeconds')
  } else if (Number(grace[1]) < 40) {
    violations.push(`deploy/k8s/gateway.yaml: terminationGracePeriodSeconds ${grace[1]} is below 40 (30 s drain + preStop margin)`)
  }
  if (!/preStop:/.test(text) || !/preStop:[\s\S]*?\/drain/.test(text)) {
    violations.push('deploy/k8s/gateway.yaml: preStop must call /drain after endpoint removal')
  }
  if (!/minReadySeconds:\s*\d+/.test(text)) {
    violations.push('deploy/k8s/gateway.yaml: missing minReadySeconds')
  }
}

try {
  lintNginx()
  lintKubernetes()
} catch (error) {
  violations.push(error instanceof Error ? error.message : String(error))
}

if (violations.length > 0) {
  console.error('✗ the edge configuration would break streaming:')
  for (const violation of violations) console.error(`  ${violation}`)
  process.exit(1)
}
console.log('✓ the edge configuration preserves streaming (least_conn, buffering off, long read timeout).')

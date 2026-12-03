/**
 * 局域网地址判断（`shared/lan.ts`）。
 *
 * ⚠️ 这份判断**同时把关两件事**：
 *    ① CORS 允不允许这个来源（现场演示要放行局域网）
 *    ② 开发验证码收件箱允不允许这个来源读码（手机连局域网只能从这里读）
 *    两边共用同一个函数，所以**判错一次就是两处一起漏** ——
 *    这正是要把它钉死的原因。
 *
 * ⚠️ 边界必须测：**公网地址一律不许进来**。
 *    写成"只要是个 IP 就放行"等于变相 `*`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  isLoopback,
  isPrivateLanAddress,
  isPrivateLanHost,
  isPrivateLanOrigin,
  stripMapped,
} from '../../src/shared/lan.ts'

// 五个回环写法都要认；反向五个（含空串）都不许认，否则"本机"会放大成"任何来源"
test('回环：127 整段 + ::1 + localhost，IPv4-mapped 也算', () => {
  for (const h of ['127.0.0.1', '127.0.0.53', '::1', '[::1]', 'localhost', '::ffff:127.0.0.1']) {
    assert.equal(isLoopback(h), true, `${h} 该判回环`)
  }
  for (const h of ['192.168.1.5', '10.0.0.1', '8.8.8.8', 'example.com', '']) {
    assert.equal(isLoopback(h), false, `${h} 不该判回环`)
  }
})

// 三段私有网段与其边界值：断言挂了 = 172.16/12 的边界写错，现场演示连不上或放大放行
test('RFC1918 三段放行，边界外不放行', () => {
  // 放行的
  for (const h of ['10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.254', '192.168.43.19']) {
    assert.equal(isPrivateLanHost(h), true, `${h} 该判私有`)
  }
  // ⚠️ 172.15 / 172.32 是**边界外** —— 差一位就出网段，最容易写错
  for (const h of ['172.15.0.1', '172.32.0.1', '11.0.0.1', '192.169.0.1', '192.167.0.1']) {
    assert.equal(isPrivateLanHost(h), false, `${h} 不该判私有`)
  }
})

// 含运营商级 NAT 的 100.64.0.1：断言挂了 = CORS 与验证码收件箱对全网开放
test('⚠️ 公网地址一律不放行（写成"是 IP 就放行"等于变相 *）', () => {
  for (const h of ['8.8.8.8', '1.1.1.1', '203.0.113.7', '114.114.114.114', '100.64.0.1']) {
    assert.equal(isPrivateLanHost(h), false, `${h} 是公网，不许放行`)
    assert.equal(isPrivateLanOrigin(`http://${h}:4399`), false, `${h} 的 origin 不许放行`)
  }
})

// `::ffff:192.168.1.5` 不还原就判不出私有 —— 手机上会一直提示"连不上"
test('IPv4-mapped IPv6 要还原成 IPv4 再判（Node 双栈监听常给这种）', () => {
  assert.equal(stripMapped('::ffff:192.168.1.5'), '192.168.1.5')
  assert.equal(stripMapped('192.168.1.5'), '192.168.1.5')
  assert.equal(isPrivateLanAddress('::ffff:192.168.1.5'), true)
  assert.equal(isPrivateLanHost('::ffff:10.1.2.3'), true)
})

// 四个畸形 origin 都不许抛：它在 CORS 回调里跑，抛一次就是一个 500
test('isPrivateLanOrigin：解析不了的 origin 判 false，不抛', () => {
  assert.equal(isPrivateLanOrigin('http://192.168.1.5:4399'), true)
  assert.equal(isPrivateLanOrigin('https://192.168.1.5'), true)
  assert.equal(isPrivateLanOrigin('http://localhost:4399'), true)
  // ⚠️ 空串/乱码不许抛异常 —— 它在 CORS 回调里跑，抛了会变成 500
  for (const bad of ['', 'not a url', '://x', 'http://']) {
    assert.equal(isPrivateLanOrigin(bad), false, `${JSON.stringify(bad)} 该判 false`)
  }
})

// 两个函数语义刻意不同：混起来会让"只允许本机"被悄悄放大成"允许整个私有网段"
test('isPrivateLanAddress 含回环（req.ip 场景），isPrivateLanHost 不含', () => {
  // ⚠️ 两者语义不同：地址判断要收回环（本机也是合法来源），
  //    "私有网段"判断不收回环 —— 混起来会让"只允许本机"被悄悄放大
  assert.equal(isPrivateLanAddress('127.0.0.1'), true)
  assert.equal(isPrivateLanHost('127.0.0.1'), false)
  assert.equal(isPrivateLanAddress('192.168.0.9'), true)
  assert.equal(isPrivateLanAddress('8.8.8.8'), false)
})

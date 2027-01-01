# 成都官方直播

默认开启，成都五套电视、蓉城先锋和 17 路区县电视共 23 路，归入「四川」。后台的「正常」表示固定频道表加载成功，播放时才请求官方接口。

2027-01-01 核对[看度电视直播列表](https://rmtapi.cditv.cn/list/4845/1.html)，影视文艺（CDTV-4）已下架，[原详情](https://rmtapi.cditv.cn/show/4845-560.html)返回「直播不存在或已删除」。公共更名为文旅体育（CDTV-5），继续使用 `chengdu-cdtv5`。龙泉、崇州、都江堰、新津此前已从官网下架。

频道取看度官网移动版的两个栏目：主频道在「电视直播」4845，区县在「区县直播」4844，列表接口 `https://rmtapi.cditv.cn/list/{栏目}/{页码}.html`，单台详情 `https://rmtapi.cditv.cn/show/{栏目}-{编号}.html` 直接给出带 `wsSecret`、`wsTime` 的签名地址。蓉城先锋使用 `dangjiao` 路径，金牛使用独立 CDN。

旧接口 `https://mob.api.cditv.cn/show/192-{code}.html` 所在域名 2026-12-12 起解析不到（阿里、Cloudflare 公共 DNS 均 NXDOMAIN），模块已整体换到 rmtapi。官网播放器还会调用 `cstvweb.cdmp.candocloud.cn/live/getLiveUrl` 给裸地址签名，但它在 EdgeOne 后面，大陆约一半探针回 567，不作为取流入口。

每次播放获取新的官方签名。成都主频道优先高清：12-12 起高清只在 `ios_HDlive_url`（`android_HDlive_url` 为空串），依次取 `ios_HDlive_url`、`android_HDlive_url`、`android_url`、`ios_url`，并将 HTTP 升为 HTTPS；区县取 `android_url` / `ios_url`，保留官方协议。不转码、不启动浏览器。签名地址不写进频道缓存，不提供回看。

主频道的清单和分片绑定请求方 IP，均由本机通过 IPv4 转发。调度清单返回 HTTP 404 或子清单返回 HTTP 403 时，本机在原有 10 秒超时内从调度清单重试一次，重新获取子清单地址。区县台默认由本机返回清单，播放器直连视频分片。若区县台提供 HTTP 地址，则沿用 302 跳转。

官方主机与路径不写死：只接受 `cditv.cn` 及其子域、HTTP/HTTPS、`.m3u8` 结尾且带 `wsSecret`、`wsTime` 的地址，路径中的频道标识须与本台一致；主频道高清地址不合规时退回标清。

## 台标和节目单

23 路频道图来自[成都电视直播官网](https://www.cditv.cn/wap/show/4845-563.html)和[区县直播官网](https://www.cditv.cn/wap/show/4844-578.html)移动版的 `showClass.thumbs`，图片地址及具体出处保存在 `logos.js`。旧接口使用的 `xysj.cditv.cn` 图床已不可用，新版为 `cmsimg.cditv.cn`。官方图同时备份在项目内置台标包。

新闻综合、文旅体育两台通过央视网 `cdtv1`、`cdtv5` 取得今明两天节目单，按频道引用精确匹配。其余频道暂缺官方节目单；看度详情 `billcontent` 全空，所查官网 `playbill` 接口没有可用编排。

## 验证

2027-01-01 通过本地服务逐台复测，23 路均取得过实际 TS 分片并解码出首帧。部分主频道首次请求调度清单时出现 404、子清单 403 或超时，复测恢复。下方探针直连上游，检查清单、分片格式和音视频信息，不经过本机转发和重试。

在项目根目录复测默认两个样本或全部频道，需要 Node.js 20+ 和 FFmpeg：

```sh
node scripts/probe-chengdu.mjs
node scripts/probe-chengdu.mjs --all --output /tmp/chengdu-check.json
```

探针不输出签名地址；有频道失败时退出码为 1。离线回归测试已加入 `npm test`：

```sh
node scripts/test-chengdu.mjs
node scripts/test-chengdu-epg.mjs
```

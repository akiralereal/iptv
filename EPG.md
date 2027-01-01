# 节目单（EPG）接入记录

各抓取模块的节目单接到哪一步、来源是什么、踩过哪些坑，都记在这里；下面的规则是新增或修改子模块时都要照着来的。`npm test` 里的 `scripts/test-epg-doc.mjs` 会检查：每个注册的模块都在状态表里，且标「已接入」的恰好是代码里挂了 `epg` 的那些——加了模块忘了登记，测试会直接指出来。新增模块或频道时台标与节目单的完整步骤见 [ADD-CHANNELS.md](ADD-CHANNELS.md)。

## 规则

1. **只用各台官方来源**：官网、官方 App、官方 CDN 上的节目单。不用 tvmao、epg.pw、51zmt、erw 这类聚合站，也不内置任何第三方 XMLTV 源——先后内置过的 51zmt 退化到只剩央视卫视、erw 于 2026-10-01 起停止免费下载，默认源的可用性不该系在个人站点上。找不到官方来源，就在状态表标「无官方节目单」，写明查过哪些地方。
2. **来源顺序**：咪咕自带 → 模块官方节目单 → 用户在后台「设置 → EPG 聚合」自己加的外部源。每个频道只取一家，前面给了的后面不再覆盖。
3. **用户可以让外部源优先**：外部源勾了「优先于官方节目单」（`epg-sources.json` 里的 `overrideOfficial: true`），它**当前还有没播完节目**的频道就改用它，咪咕与模块官方节目单让出来；源停更只剩过期数据时，自动让回官方。外部源之间，勾了的排在最前，其余按优先级数字从小到大。模块节目单不需要为此做任何事，流水线统一处理。
4. **节目单代码与取流代码分开**：每个模块的节目单放在 `extractors/<id>/epg.js`，契约见 `extractors/registry.js` 里的 `epg` 一节。`epg.js` 只 import 模块目录内的纯文件（签名、频道表这类共用逻辑拆成模块内的 `sign.js` / `auth.js` / `channels.js`，取流那边也改用它，行为不变）和下面这几个零依赖工具，只用注入的 `fetchImpl`。连同零依赖的 `utils/epgXmltv.js`、`utils/cntvEpg.js`（央视网通用提供者：北京、甘肃卫视、延边卫视共用，只需给「ref → 代号」表）与 `scripts/build-epg.mjs`，整套能拆出去独立维护。
5. **频道配对**：有 `deferredRef` 的按 ref 对；直链频道（没有 ref，如南京、福州）按「所属模块 + 频道名精确一致」对；同名频道来自不同模块时按播放列表顺序逐个试，前一个官方没发才轮到下一个。不按名字模糊猜。
6. **数据清理约定**：占位（「精彩节目」之类）、冻结模板、只有已播出内容的回看列表，都当「官方没发」返回 `[]`；不到一分钟的碎片和宣传片、片头片尾这类串联包装按需剔除，空档保留；同一时刻只留一条，重叠的截到下一条开始；时间一律显式按来源时区换算（大陆 +08:00，日韩 +09:00），不依赖运行机器的时区。
7. **每个模块都登记在状态表**：接上了、官方没有、不适用、还没查，都要写一行（测试强制）。
8. **探测别猛刷**：江西今视频的阿里云 WAF 猜了约 60 次路径就把本机 IP 封了半小时以上。大陆才能访问的接口用 Globalping 大陆探针确认。

单独产出 / 核对某个模块：`node scripts/build-epg.mjs <模块 id> [-o 文件]`，只用模块节目单产出一份 XMLTV，不经过播放列表。流水线的 iptv 一侧在 `utils/moduleEpg.js`（模块节目单）与 `utils/epgAggregator.js`（外部源）。

## 按地区选用外部节目单

在「设置 → EPG 聚合」添加源或直接在已有源卡片勾选「中国大陆」「港澳台」「海外」，每个源可多选。新增源、订阅卡片一键添加的源和没有 `regions` 字段的旧配置默认全选。至少保留一项，停用整个源可取消勾选源名称。修改后点「立即刷新并应用」或等下一轮完整更新。

- 默认先用咪咕、各模块及独立保留的官方节目单。外部源只为所选地区补缺。手动勾选「优先于官方节目单」也只会覆盖所选地区中仍有节目的频道。已有源的覆盖开关保持原设置。
- 例如只想用全球表补港澳台和海外节目，可只勾选「港澳台」「海外」，保留官方优先。筛选发生在本地，下载和缓存的仍是原表。
- 根据播放列表的模块来源、M3U 地区标记、频道名称和原始分组判断地区，必要时参考 XMLTV 频道地区标记。配置档内的移动和改名不影响共享节目单。全选包含地区不明的频道，部分勾选时跳过地区不明或标记冲突的频道。
- `epg-sources.json` 中每个源独立保存 `regions`，可选值为 `mainland`、`hmt`、`overseas`。

## 添加大型外部节目单

在「设置 → EPG 聚合」添加 HTTP(S) 地址，保存后点「立即刷新并应用」。可以直接填 `.xml.gz`，也可以填明文 `.xml`。程序按文件内容识别 gzip，无需手动解压。第三方地址仍由用户自行添加。

- 每个源下载和解压后的大小分别限制为 1 GiB，最多 10 万个频道。下载连续 60 秒没有进度或总时长超过 10 分钟时停止。刷新失败会尝试沿用上次成功的缓存。
- 全表以 gzip 缓存到磁盘，刷新期间新旧缓存会同时占用空间。程序分批读取频道及节目时间，再分批写入播放列表命中的节目。只看少数地区时，用分区表更省流量和磁盘空间。
- 同一份表里多个频道 ID 匹配到同一名称时，只选一套排期。优先选择还有节目未结束的频道，其次选择 ID 归一后直接匹配的频道，条件相同则按表内频道声明顺序选择。不同地区有同名台时，建议把目标地区的分区表排在全球表前面。

## 关闭直播后保留官方节目单

如果北京卫视的直播来自自己的订阅，可以关闭北京广播电视台的直播模块，再到「设置 → EPG 聚合 → 独立保留模块官方节目单」勾选「北京广播电视台」。选择即时保存，下次完整更新生效。要立即生成节目单，点「立即刷新并应用」。

- 默认不额外选择模块。选项保存在 `data/epg-sources.json` 的 `officialModules` 数组中，例如 `["beijing"]`。关闭外部 EPG 聚合不影响这份选择。
- 仅下表标为「已接入」的模块支持独立取节目单。咪咕自带的节目单仍跟随咪咕直播。勾选只调用节目单接口，不开启直播模块，也不增加线路。
- 只为播放列表中归一后同名的频道取节目单。开启频道名归一时也识别用户设置的别名。没有对应频道就不抓取。
- 咪咕和频道所属模块优先。没有节目时，按模块列表顺序尝试勾选的官方来源，最后由外部源补齐。外部源勾选「优先于官方节目单」的规则照常生效。

## 给新模块接节目单

1. **先找官方来源**：官网直播页的 JS（搜 `epg`、`program`、`playbill`、`schedule`、`节目单`）、模块取流已经在用的接口家族、App 分享页。用真实请求确认能取到哪几天、未来日期是真编排还是占位 / 模板（规则 1、8）。
2. **写 `extractors/<id>/epg.js`**：`days`（从今天起取几天）、`channels()`（同步返回 `{ ref, name, key }`）、`programmes(key, day, { fetchImpl, timeoutMs })`（`day` 是上海日期 YYYYMMDD，返回按开始时间排好的 `{ title, start, stop }` 毫秒时间戳）。官方当天没发返回 `[]`，接口出错才抛。按规则 4、5、6 写。
3. **挂上模块**：`index.js` 里加 `epg` 字段、`capabilities.epg: true`。
4. **测试**：`scripts/test-<id>-epg.mjs`，夹具按真实响应裁剪、全程离线，核对提供者的频道与模块实际输出一一对应，分别在本机时区、`TZ=UTC`、`TZ=America/Los_Angeles` 下跑；加进 `package.json` 的测试链。
5. **实测**：`node scripts/build-epg.mjs <id>`，抽查两三个节目的播出时间（央视《新闻联播》转播应在 19:00）。
6. **更新下面的状态表**。

## 各模块状态

状态只用这几种：**已接入**（模块挂了 `epg`）、**咪咕自带**、**无官方节目单**（调研过，官方没有可用的）、**不适用**（直播间、景观机位这类本来就没有节目单）、**未调研**。

江门综合因官方直播 CDN 持续返回 502，于 2026-10-27 暂时移除，当前不参与频道输出与节目单聚合；解析文件保留供恢复。

2026-09-25 第二轮接入后本地一轮完整更新：模块节目单补上 146 个频道，全部频道中有节目单的 223 个（当时还含后来移除的大爱、GOOD TV 共 4 路；其后接入的陕西、天津、北京、甘肃卫视、延边卫视、宁夏、澳门莲花卫视、泉州未计入）。

<!-- epg-status:start -->
| 模块 | 名称 | 状态 | 覆盖 | 天数 | 官方来源 | 备注 |
|---|---|---|---|---|---|---|
| `migu` | 咪咕视频 | 咪咕自带 | 自有频道 | 8 | program-sc.miguvideo.com；部分央视走 CNTV epginfo3 | 旧通道（utils/playback.js），优先级最高；今天决定是否算已覆盖（今天没发让给模块），明天补在后面；另带往前 6 天给回看用（咪咕回看从当前起滚动 168 小时，节目单接口给往前 6 天、再早全空，2026-11-19 实测），往日的存在数据目录 `epg-cache/migu-history/`、每台每天只取一次（utils/epgHistory.js） |
| `yangshipin` | 央视频 | 已接入 | 73/73 | 2 | capi.yangshipin.cn/api/yspepg/program/{livePid}/{日期} | 对象存储上的静态 protobuf；国学频道官方无文件（与河南国学频道同一个台，由河南补） |
| `fengshows` | 凤凰卫视 | 已接入 | 3/3 | 5 | api.fengshows.cn/live/{id}/resources | 今天、明天和过去三天，按滚动 72 小时保留可回看的节目。往日节目单缓存到 `epg-cache/fengshows-history/`，开始时间是 UTC 时间戳 |
| `hkstv` | 香港卫视 | 已接入 | 1/1 | 2 | hkstv.tv/services/live/epg | 接口不带频道参数，给的是官网当前默认的那一路 |
| `tdm` | 澳门 | 已接入 | 6/6 | 2 | www.tdm.com.mo/api/v1.0/program-list/{日期}?channelId={号}&type=0 | 官网直播页自用的 JSON；一份是一个播出日（07:00 → 次日凌晨），上海一天取前一天与当天两份拼；只给开始时间，结束取下一档；标题繁体照原样；接口只对大陆以外开放 |
| `lotustv` | 澳门莲花卫视 | 已接入 | 1/1 | 2 | www.lotustv.mo/zh/programme | 服务端渲染的 HTML，一页本周一到周日，标签只写日号、没有日期参数；只给开始时间，结束取下一档；周日取不到下周一；节目名繁体照原样 |
| `asian-live` | 亚洲与国际直播 | 已接入 | YTN、NHK World | 2 | NHK：masterpl.hls.nhkworld.jp/epg/w/{日期}.json；YTN：m.ytn.co.kr/schedule.php | UTC+9，上海的一天对应当地 01:00–次日 01:00；YTN 是网页抓取；CNA、France 24 English / Français 只为把最高档挪到最前，节目单还没调研 |
| `bilibili-live` | 哔哩哔哩直播 | 不适用 | — | — | — | 直播间 |
| `youtube-live` | YouTube 直播 | 不适用 | — | — | — | 用户订阅的频道与单场直播，无统一线性节目单 |
| `douyin-live` | 抖音直播 | 不适用 | — | — | — | 直播间 |
| `huya-live` | 虎牙直播 | 不适用 | — | — | — | 直播间 |
| `douyu-live` | 斗鱼直播 | 不适用 | — | — | — | 直播间 |
| `yy-live` | YY 直播 | 不适用 | — | — | — | 频道名取自直播间标题，无独立节目单 |
| `anhui` | 安徽 | 无官方节目单 | — | — | — | 官网频道页已改跳新闻；安徽视讯 App 1.0.174（2026-09-25 拆包）是爱加密整包壳，桩 dex 13 KB、载荷在 assets/ijiami.dat，不脱壳、到此为止；公开网页端只有微直播活动接口 |
| `liaoning` | 辽宁 | 无官方节目单 | — | — | — | 北斗融媒省台与沈阳台；getProgram 只列已播回看、没有预告，未接入节目单；辽宁卫视由咪咕 / 央视频覆盖 |
| `beijing` | 北京广播电视台 | 已接入 | 7/9 电视 | 2 | api.cntv.cn/epg/getEpgInfoByChannelNew?c=btv{n} | 北京时间官网没有节目单，取央视网（代号 btv1 卫视…btv9 新闻，逐个试出来的）；体育休闲 btv6 官方为空，卡酷少儿试不出代号（咪咕、央视频也没有这两台）；北京时间 App 有节目单页面，但包是 360 加固、在模拟器里启动即自杀，正式版也不信任用户证书，接口拿不到，不再往下（不绕过 App 的防护）；电视频道要部署者 Cookie 才出现 |
| `beijing-scenic` | 北京景观 | 不适用 | — | — | — | 官网免登录的活动 / 慢直播 |
| `chongqing` | 重庆 | 无官方节目单 | — | — | — | 频道详情的 playbillid / billcontent 为空，其余路径 404 |
| `sichuan` | 四川 | 无官方节目单 | — | — | — | 官网直播页与四川观察 App（9.11.2 拆包核对）都没有电视节目单；programs/{id}/dates 是栏目往期视频不是节目单；四川卫视由咪咕 / 央视频覆盖，康巴卫视央视网也没收 |
| `chengdu` | 成都 | 已接入 | 2/23 | 2 | api.cntv.cn/epg/getEpgInfoByChannelNew?c=cdtv1 / cdtv5 | 新闻综合、文旅体育取央视网今明两天节目单；其余主频道代号返回 params error；看度详情 billcontent 全空，官网 playbill 的 CDTV-1 今明两天 lists 均为空，区县暂无可用官方节目单 |
| `sichuan-cities` | 四川市州 | 已接入 | 3/25 | 2 | m.i0834.cn/v2/cms/public/lives/{id}/playlists；pzhxinwen.cn/rftapi/api/rft/getEpgInfo | 凉山新闻综合、彝语综合及攀枝花新闻综合取官方今明两天；其余 22 路表为空、占位或暂无公开编排，详见模块 README 与 APPS.md |
| `dalian` | 大连 | 已接入 | 3/3 | 2 | wan-dlrm.dlrm.cn/app/tv/programs | 与取流共用匿名 SM2 令牌 |
| `gansu` | 甘肃 | 已接入 | 1/6 | 2 | api.cntv.cn/epg/getEpgInfoByChannelNew?c=gansu | 甘肃台自己的 getTvProgramList 全空、也不是带时间的节目表；甘肃卫视取央视网（央视频也有），五个地面频道央视网、央视频都没收 |
| `gdtv` | 广东 | 已接入 | 14/17 | 2 | gdtv-api.gdtv.cn/api/tv/v2/tvMenu | HMAC-SHA256 签名，key/secret 取自官网 WASM 签名模块（别直接跑官网签名脚本，里面有反 Node 陷阱）；经典剧、纪录片、健康官方为空 |
| `redbull` | Red Bull TV | 未调研 | — | — | www.redbull.tv/en_US/epg；tv-api.redbull.com | 本次接入轮播目录和动态赛事；官方 EPG 页面已确认，逐节目时间表尚未接入 XMLTV，赛事标题显示在频道名中 |
| `xumo` | Xumo Play | 未调研 | — | — | play.xumo.com/live-guide；valencia-app-mds.xumo.com | 本次移植直播目录、最高画质和字幕；官网当前节目标题及时间已确认，完整逐日节目表尚未接入 XMLTV，不用占位节目补齐 |
| `gdsport-events` | 广东体育赛事 | 不适用 | — | — | gdsport-m.itouchtv.cn；api.itouchtv.cn/liveservice | 动态赛事直播间，名称含赛事标题；详情只有场次信息，不套用广东体育电视频道的节目单 |
| `tencent-sports` | 腾讯体育 | 不适用 | — | — | matchweb.sports.qq.com | 按北京时间分昨天、今天、明天，预告和直播共用赛事入口。免费及会员回放为独立点播条目，不套用电视回看模板 |
| `websports` | WebSports | 不适用 | — | — | — | 第三方赛事网站，每场比赛一个频道，名称含开赛时间与对阵 |
| `gztv` | 广州 | 无官方节目单 | — | — | — | 广视网直播页没有节目单，频道数据里的节目字段为空；旧节目单域名已失效 |
| `gzstv` | 贵州 | 无官方节目单 | — | — | — | 官网接口只给标题与流地址；动静 App（2026-09-25 拆包，官网直链 120 MB）是梆梆 DexHelper + zxprotect 加固，单个 137 MB 的假 dex，不脱壳、到此为止 |
| `gxtv` | 广西 | 已接入 | 6/7 | 2 | api2019.gxtv.cn/memberApi/programList/selectListByChannelId | POST，实际按频道名查；只给开始时间与时长；广西移动官方不展示节目单 |
| `quanzhou-minnan` | 泉州 | 已接入 | 2/2 | 1 | wxqz2.qztv.cn（备 www.qztv.cn、control-center.qztv.cn）新闻综合、闽南语播放页 | 服务端渲染的节目表，完整日期标签给最近七天到今天、没有明天；每档有起止时间，末档结束写次日时刻；三个域名同一源站、各挂一套阿里云 WAF，偶发人机验证，三个都被拦本轮就没有 |
| `quanzhou-county` | 晋江、石狮 | 已接入 | 1/2 | 2 | 两台官网直播页的云直播接口 cloudlive-manage-mapi/api/topic/program/list（mapi.ijjnews.com、mapi-new.chinashishi.net），app_secret 写在官网页面脚本里 | 与福建省级同一平台，star/end 是 unix 秒；石狮今明两天真编排、07:00 起，偶有全空格标题的空档条目丢掉；晋江天天只有 24 条整点「精彩节目」占位，当官方没发；照样每轮去取，哪天官方真排了就自动有；两台都是直链，按名对上 |
| `guangdianyun-beijing` | 市县台·北京 | 已接入 | 0/1 | 2 | programme.guangdianyun.tv/v1/programme/Index/getListByChannel?channelId&uin&date | 广电云官网播放页同一接口，免登录；每条只有当天 HH:MM:SS，按上海日期拼，结束不大于开始按跨午夜；濮阳新闻综合整点「节目回放」是回看占位丢掉；表为空的台当官方没发，照样每轮去取；各省「慢直播」是固定机位，不去取。20 个省份模块共用这一套，下面各行只列各省覆盖。本省官方表目前全空 |
| `guangdianyun-heilongjiang` | 市县台·黑龙江 | 已接入 | 2/2 | 2 | 同上 | 同上（市县台·北京）；有节目：大庆新闻综合、大庆教育 |
| `guangdianyun-liaoning` | 市县台·辽宁 | 已接入 | 1/2 | 2 | 同上 | 同上（市县台·北京）；有节目：金普新闻综合 |
| `guangdianyun-hebei` | 市县台·河北 | 已接入 | 0/3 | 2 | 同上 | 同上（市县台·北京）；本省官方表目前全空 |
| `guangdianyun-shanxi` | 市县台·山西 | 已接入 | 1/7 | 2 | 同上 | 同上（市县台·北京）；有节目：曲沃新闻综合 |
| `guangdianyun-shandong` | 市县台·山东 | 已接入 | 0/3 | 2 | 同上 | 同上（市县台·北京）；本省官方表目前全空 |
| `guangdianyun-anhui` | 市县台·安徽 | 已接入 | 0/7 | 2 | 同上 | 同上（市县台·北京）；本省官方表目前全空 |
| `guangdianyun-henan` | 市县台·河南 | 已接入 | 2/8 | 2 | 同上 | 同上（市县台·北京）；有节目：濮阳新闻综合、濮阳公共 |
| `guangdianyun-hubei` | 市县台·湖北 | 已接入 | 3/21 | 2 | 同上 | 同上（市县台·北京）；有节目：黄石新闻综合、黄石都市、阳新综合 |
| `guangdianyun-hunan` | 市县台·湖南 | 已接入 | 5/14 | 2 | 同上 | 同上（市县台·北京）；有节目：长沙新闻综合、长沙政法、株洲新闻综合、株洲公共、长沙文旅 |
| `guangdianyun-jiangxi` | 市县台·江西 | 已接入 | 0/1 | 2 | 同上 | 同上（市县台·北京）；本省官方表目前全空 |
| `guangdianyun-jiangsu` | 市县台·江苏 | 已接入 | 0/3 | 2 | 同上 | 同上（市县台·北京）；本省官方表目前全空 |
| `guangdianyun-zhejiang` | 市县台·浙江 | 已接入 | 6/25 | 2 | 同上 | 同上（市县台·北京）；有节目：富阳新闻综合、临平新闻、奉化新闻综合、安吉新闻综合、兰溪新闻综合、临安电视台 |
| `guangdianyun-fujian` | 市县台·福建 | 已接入 | 4/13 | 2 | 同上 | 同上（市县台·北京）；有节目：福清综合、泉港一套、永春综合、集美综合 |
| `guangdianyun-guangdong` | 市县台·广东 | 已接入 | 1/2 | 2 | 同上 | 同上（市县台·北京）；有节目：信宜综合 |
| `guangdianyun-guangxi` | 市县台·广西 | 已接入 | 0/3 | 2 | 同上 | 同上（市县台·北京）；本省官方表目前全空 |
| `guangdianyun-guizhou` | 市县台·贵州 | 已接入 | 0/2 | 2 | 同上 | 同上（市县台·北京）；本省官方表目前全空 |
| `guangdianyun-sichuan` | 市县台·四川 | 已接入 | 0/3 | 2 | 同上 | 同上（市县台·北京）；本省官方表目前全空 |
| `guangdianyun-xinjiang` | 市县台·新疆 | 已接入 | 3/5 | 2 | 同上 | 同上（市县台·北京）；有节目：阿克苏汉语综合、阿克苏维语综合、阿克苏党员教育 |
| `guangdianyun-hainan` | 市县台·海南 | 已接入 | 0/1 | 2 | 同上 | 同上（市县台·北京）；本省官方表目前全空 |
| `shandong-counties` | 山东市县 | 已接入 | 1/224 | 2 | app.litenews.cn/v1/app/play/tv/program?orgid&channelid&time | 闪电新闻融媒平台同一接口，免登录；time 是 unix 秒，落在哪天给哪天，没排回「不存在的节目单」；不带 time 会退回最近一份同星期几的旧编排（多数停在 2022～2026 年间），所以只认 data.date 正好是那天的；每条只有当天 HH:MM:SS，结束不大于开始按跨午夜；当时只有崂山频道排了当天起往后几天，其余台照样每轮去取 |
| `putian` | 莆田 | 已接入 | 2/3 | 2 | mapi.ptbtv.com/api/v1/program.php | 官网直播页与莆田TV App 同款，和厦门同一套 M2O 接口，按 channel_id 与 zone（相对服务器今天的天数）取，不用签名；和取流一样挂在网宿人机验证后面，浏览器 UA 回挑战页，用 Node 自己的 UA；start_time 是 unix 秒、toff 是时长，首尾相接；一套、二套每天 06:00 起真编排，往后排了三四天；仙游电视台天天 24 条整点「精彩节目」占位，当官方没发，照样每轮去取 |
| `ningde` | 宁德 | 无官方节目单 | — | — | — | 分享页节目单组件调的 Live/getProgram 昨今明三天全是 24 条整点「精彩节目」占位，页面自己也把节目名写死成「精彩节目」；海博地市台同样只有占位；央视网试过 ningde / ningde1 都是 params error |
| `fjtv` | 福建 | 已接入 | 9 路 | 2 | 省级 mapi-plus.fjtv.net 云直播 program/list；厦门 mapi1.kxm.xmtv.cn/api/v1/program.php；福州 app.zohi.tv/video/player/playbill | 东南卫视、厦视三套、海博地市只有占位；福州只列自办栏目、只有今天，少儿不收 |
| `jlntv` | 吉林 | 已接入 | 1/15 | 2 | api.cntv.cn/epg/getEpgInfoByChannelNew?c=yanbian | broadcast/programs 只维护广播，电视频道全空；延边卫视取央视网，节目名是朝鲜语（官方原样）；吉林卫视由咪咕 / 央视频覆盖，其余央视网没收 |
| `jlntv-scenic` | 吉林风景 | 不适用 | — | — | — | 慢直播机位 |
| `jxntv` | 江西 | 无官方节目单 | — | — | — | 官网与今视频 App 后端都没有；App 接口有阿里云 WAF；今视频 6.2.6（2026-09-25 拆包，官网只指向应用宝）是爱加密壳，桩 dex 13 KB，不脱壳、到此为止 |
| `hebtv` | 河北 | 已接入 | 6 路电视 | 2 | api.cmc.hebrts.cn/spidercrms/api/live/liveShowSet/findNoPage | POST，公开 tenantId；频道号与取流无关 |
| `hebtv-scenic` | 河北景观 | 不适用 | — | — | — | 美丽河北城市慢直播 |
| `hbtv` | 湖北 | 已接入 | 6/6 | 2 | cjy-iptv.hbtv.com.cn/wxcms3/remote-wx/api/cj-cloud/play/{账号}/show | 长江云 TV 遥控页接口，固定公开 Authorization、账号段传 null（2026-09-25 确认保留） |
| `heilongjiang` | 黑龙江 | 无官方节目单 | — | — | — | 极光新闻 H5 只有流地址；旧节目单域名已解析不到；极光新闻 8.8.3（2026-09-25 拆包，业务 dex 明文）没有任何节目单接口、数据模型或界面文案，live/getTVInfo 只给台标与流地址，按日期的只有新闻联播回看，App 里也没有 |
| `hnntv` | 海南 | 已接入 | 7/7 | 2 | www.hnntv.cn/mi4-web/tv/get_menu_list_by_date | 2026-12-19 官网改版换的接口（原 /api/schedule/byDay 已 404）；按天取，一次一天，只有钟点、日期取返回里的 date |
| `hntv` | 河南 | 已接入 | 13/13 | 1 | pubmod.hntv.tv/program/getAuth/vod/originStream/program/{cid}/{零点秒} | sha256 签名；明天以后是冻结的周模板，按没发处理 |
| `cztv` | 浙江 | 已接入 | 9/9 | 2 | p.cztv.com/api/paas/program/{台号}/{日期} | 播出日志粒度，剔除广告、宣传片碎片；未来日期是「精彩节目」占位 |
| `hangzhou` | 杭州 | 无官方节目单 | — | — | — | 葫芦网看电视页内嵌的节目表全天是 24 条整点「精彩节目」占位（页面切日期用的 /m2o/program_switch.php 回空），频道接口的 cur_program 同样是「精彩节目」、use_self_program 为 0；mapi.hoolo.tv 上试过 program.php、program_list.php、channel_program.php 都被 openresty 403；央视网试过 hangzhou / hangzhou1 / hztv / hztv1 / xihumingzhu 都是 params error，央视频、咪咕也没收 |
| `ningbo` | 宁波 | 无官方节目单 | — | — | — | 宁波广电网的「电视节目单」是每周一篇文章，节目表是一套、二套两张图片（没有三套、四套），没有可读的数据；频道资料 JSONP 只有地址；央视网 nbtv1–nbtv5 有数据，但每天一模一样（9 月 1 日与 10 月 6 日逐条相同），还是「看看看」「汇市直通车」这些旧栏目，和官方本周节目表对不上（官方 7:05 宁波新闻重播、18:30 看点），是冻结模板，不用 |
| `jiaxing` | 嘉兴 | 无官方节目单 | — | — | — | 趣看播放器的节目表接口 qukanvideo.com/h5/channel/view/item/list?liveId=&day= 只有已播出的日子有数据（且多为「无版权」时段块），今天、明天都是空数组，和辽宁北斗一样只是回看列表；央视网试过 jiaxing / jiaxing1 / jxtv 都是 params error，央视频、咪咕也没收 |
| `zhejiang-local` | 浙江地方台 | 无官方节目单 | — | — | 官方趣看 H5 channel/view/item/list | 2026-10-28 实测今明两天：东阳均为「普通节目」占位；衢江、江山均为空，不把占位或空表当节目单 |
| `taizhou` | 台州（天台和合） | 无官方节目单 | — | — | — | 和合天台 App 的看电视页只提供直播入口及栏目回看；趣看官方播放器今明两天均显示暂无数据，channel/view/item/list?liveId=1783497905770300&day= 的两天响应均为空数组；央视网 tiantai、tiantai1、tttv 返回 params error，所查央视频、咪咕公开目录未收录 |
| `shaoxing` | 绍兴 | 已接入 | 3/3 | 2 | app.shaoxing.com.cn/video/player/playbill | 官网直播播放器公开接口，stream_id 为 78、75、74，start_time / end_time 为上海日期的 Unix 秒区间；已核验今明两天有真实编排，starttime / endtime 为秒级起止时间，过滤节目预告、宣传包装和「精彩节目」占位，按频道 ref 精确匹配 |
| `jstv` | 江苏 | 已接入 | 10/10 | 1 | live-lizhi.jstv.com/api/Channel/Epg | 匿名 JWT；频道要用导航里的 extraId |
| `wuxi` | 无锡 | 已接入 | 5/5 | 2 | bb-mapi.wifiwx.com/api/open/wxbb/ds_program.php | 无锡博报分享页节目表弹窗同款，appid/appkey 写在网页公开脚本里；start_time 是 unix 秒、toff 是时长，首尾相接；每天末尾有 toff 为 0 的收尾标记、同一时刻偶有重复，丢掉；明天排到傍晚；太湖明珠网官网节目单挂在 360 磐云 JS 验证后面、页面只有「精彩节目」占位，不用 |
| `yancheng` | 盐城 | 已接入 | 2/2 | 2 | frontendyc.0515yc.cn/cloudlive-manage-mapi/api/topic/program/list | 盐城网电视直播页公开接口，保留官方秒级起止时间，按 ref 配对，过滤精彩视频与导视占位；今明两天均已核对真实编排 |
| `nantong` | 南通 | 已接入 | 3/3 | 1 | web.ntjoy.com/website/external/externalService（getBroadcastList） | 江海明珠网官方当天节目单，公开网页签名；按 ref 精确匹配，保留电视剧等未开放网络直播的节目，时间明确为北京时间，不补造空档 |
| `yangzhou` | 扬州 | 已接入 | 4/4 | 2 | vapp.96189.com/setsail/external/externalService?service=getProgramList | 扬州发布 App H5 频道页同款，params 是 JSON（channelId、起止 yyyyMMddHHmmss 北京时间）；按「与当天有重叠」返回，会带前一天跨零点的那档，按开始时间筛；开播前不到一分钟的国歌丢掉；明天排到傍晚、后天为空 |
| `iqilu` | 山东 | 已接入 | 9/9 | 2 | sdxw.iqilu.com/v1/app/play/program/qilu | 闪电新闻后端，频道号 24–32（不是 _pdCid） |
| `sztv` | 深圳 | 已接入 | 6/7 | 1 | hls-api.sztv.com.cn/api/getEpgs | 深圳少儿官方为空 |
| `meizhou-hakka` | 梅州 | 无官方节目单 | — | — | — | hellohakka.cn 网页端（kan0512 融媒 App 壳）没有节目单页；接口 mzxjapi.hellohakka.cn/api/app/channel/static/list 在网页代码里只有地址、没有调用，裸请求回「必传参数不正确」，参数只在原生 App 里，不再往下拆；央视网试过 meizhou / meizhou1 都是 params error，央视频、咪咕也没收 |
| `njtv` | 南京 | 已接入 | 4 路电视 | 2 | apigateway.nbs.cn/Liveprogram/getEPGByTaskId | 直链频道，按名对上 |
| `njtv-scenic` | 南京景观 | 不适用 | — | — | — | Live 南京城市景观机位 |
| `nmtv` | 内蒙古 | 无官方节目单 | — | — | — | broadcast/programs 只维护广播，电视频道停在 2023 年；央视网有蒙语台（代号 neimenggu2）但连日为空，内蒙古卫视由咪咕 / 央视频覆盖 |
| `shanxi` | 山西 | 已接入 | 9/16 | 2 | apphhplushttps.sxrtv.com/epg/{key}.json | JSONP；7 个地市台官方文件为空；末档拉到次日早上的按下一档截断 |
| `shaanxi` | 陕西 | 已接入 | 8/8 | 1 | qidian.sxtvs.com/api/v3/program/tv?channel={key} | 只给服务器当天、只有 HH:mm，按响应 Date 头认日期；同一时刻两条留后一条；末档 23:59 接到 24:00 |
| `tianjin` | 天津 | 已接入 | 7/7 | 2 | jyapi2.wisetv.com.cn:8684/v3/tv/programs/show/{起}/{止}/{频道ID} | 与取流共用津云 App 内置的 ak/sk 头；区间最远到后天；明天上午起是编排计划，三小时切段与零点切段合回一条、去掉「30’」类时长批注 |
| `qinghai` | 青海 | 已接入 | 1/6 | 2 | api.cntv.cn/epg/getEpgInfoByChannelNew?c=qinghai | 云直播 program/list 对四路、任何日期（未来、频道建立之前）都即时生成 24 条整点「精彩节目」占位，每次请求 id 都是新的，与福建东南卫视同一平台同一情况；青海卫视取央视网（央视频也有），经济生活、都市、安多卫视央视网与央视频都没收；新增格尔木 App 电视接口为全天「当日回放」占位，海东节目表为空，均没有真实编排，不接作节目单 |
| `ningxia` | 宁夏 | 已接入 | 3/3 | 1 | api.ningxiahuangheyun.com/?mod=get_appdata&appid=nxtv-tv | 黄河云 App 页面配置，一次给三套（menu[].ename = nxws / nxgg / nxwl），秒级起止时间；只有今天，日期参数都不认；约 500KB，模块内缓存 10 分钟三套共用；宁夏卫视咪咕已有节目单，实际由咪咕给，黄河云补公共、文旅；每档带的官方回看地址没用 |
| `xinjiang` | 新疆 | 已接入 | 6/7 | 2 | slstapi.xjtvs.com.cn/api/TVLiveV100/TVGuideList | 新疆少儿官方为空 |
| `xizang` | 西藏 | 无官方节目单 | — | — | — | 珠峰云接口只给每台「正在播出」一条（卡片 date/enddate）；频道详情 videolive 的 ifschedule=0、节目列表全空，官网没有电视直播页。开着央视频时西藏卫视与它同名，共用央视频的节目单 |
| `yunnan` | 云南 | 已接入 | 4/7 | 2 | yntv-api.yntv.cn/index/jmd/getJmd | 防火墙要浏览器 UA + yntv.cn Referer；七彩云端三路没有节目单 |
| `qingdao` | 青岛 | 已接入 | 5/5 | 1 | video10.qtv.com.cn/api/v1/bls_adapters?channel={号}&days=1&callback=… | 官网播放页的 JSONP，channel 是播放页的频道号（QTV-1…4 为 1…4，QTV-5 为 6）；必须带官网 Referer + Origin 否则 403，连续探十来次会被按 IP 拦几分钟；days 填几都回「过去 7 天 + 今天」整天，没有明天，所以只取今天 |
| `qtv` | 青岛景观 | 不适用 | — | — | — | 城市景观机位 |
| `kankanews` | 上海 | 已接入 | 6/8 | 2 | kapi.kankanews.com/content/pc/tv/programs | MD5 签名头；魔都眼、新纪实官方没有 |
| `kankanews-scenic` | 上海景观 | 不适用 | — | — | — | 慢直播 |
| `songjiang` | 上海松江 | 不适用 | — | — | — | 慢直播 |
| `livechina` | 央视直播中国 | 不适用 | — | — | — | 景观直播 |
| `ipanda` | iPanda 官方直播 | 不适用 | — | — | — | 熊猫机位 |
| `mgtv` | 湖南 | 无官方节目单 | — | — | — | 芒果各接口只给 2010→2050 的占位；getLivePlayBill 要机顶盒参数且没有数据 |
| `overseas` | 海外频道 | 未调研 | — | — | — | 33 台来自 Samsung TV Plus、Plex、Rakuten TV、LG Channels、Xumo 等免费流媒体平台和 France 24、Arirang 官网，节目表在各平台自己的接口里，还没查 |
| `bestv-fj` | 百视通 | 已接入 | 默认七路中的 5/7 | 2 | kylinapi.bbtv.cn/5g/v1/tv/programs/{id} | 官方跨日编排按北京时间筛选，今明两天共用一次请求；多彩文体4K、都市剧场、动漫秀场、东方财经、生活时尚有数据，乐游、法治天地为空；其余 57 路本模块不另取节目单，可复用同时启用的已有来源的同名节目单 |
| `radio-hongkong` | 香港广播 | 已接入 | 11/11 | 2 | 各台官方广播节目表 | 2026-11-28 实验记录；官网仅给占位或未公布分时编排时留空 |
| `radio-guangdong` | 广东广播 | 已接入 | 10/14 | 2 | 各台官方广播节目表 | 2026-11-28 实验记录；官网仅给占位或未公布分时编排时留空 |
| `radio-macau` | 澳门广播 | 已接入 | 2/2 | 2 | 各台官方广播节目表 | 2026-11-28 实验记录；官网仅给占位或未公布分时编排时留空 |
| `radio-taiwan` | 台湾广播 | 已接入 | 33/35 | 2 | 各台官方广播节目表 | 2026-11-28 实验记录；官网仅给占位或未公布分时编排时留空 |
| `radio-fujian` | 福建广播 | 已接入 | 2/7 | 2 | 各台官方广播节目表 | 2026-11-28 实验记录；官网仅给占位或未公布分时编排时留空 |
| `radio-zhejiang` | 浙江广播 | 已接入 | 3/3 | 2 | 各台官方广播节目表 | 2026-11-28 实验记录；官网仅给占位或未公布分时编排时留空 |
| `radio-jiangsu` | 江苏广播 | 已接入 | 6/10 | 2 | 各台官方广播节目表 | 2026-11-28 实验记录；官网仅给占位或未公布分时编排时留空 |
| `radio-shanxi` | 山西广播 | 已接入 | 8/8 | 2 | 各台官方广播节目表 | 2026-11-28 实验记录；官网仅给占位或未公布分时编排时留空 |
| `radio-shaanxi` | 陕西广播 | 已接入 | 6/6 | 2 | 各台官方广播节目表 | 2026-11-28 实验记录；官网仅给占位或未公布分时编排时留空 |
| `radio-gansu` | 甘肃广播 | 无官方节目单 | 0/3 | — | — | 2026-11-28 实验记录；官网仅给占位或未公布分时编排时留空 |
| `radio-qinghai` | 青海广播 | 已接入 | 0/2 | 2 | 各台官方广播节目表 | 2026-11-28 实验记录；官网仅给占位或未公布分时编排时留空 |
| `radio-sichuan` | 四川广播 | 无官方节目单 | 0/10 | — | — | 2026-11-28 实验记录；官网仅给占位或未公布分时编排时留空 |
| `radio-neimenggu` | 内蒙古广播 | 已接入 | 6/9 | 2 | 各台官方广播节目表 | 2026-11-28 实验记录；官网仅给占位或未公布分时编排时留空 |
| `radio-hebei` | 河北广播 | 无官方节目单 | 0/7 | — | — | 2026-11-28 实验记录；官网仅给占位或未公布分时编排时留空 |
| `radio-hubei` | 湖北广播 | 无官方节目单 | 0/3 | — | — | 2026-11-28 实验记录；官网仅给占位或未公布分时编排时留空 |
| `radio-liaoning` | 辽宁广播 | 已接入 | 6/6 | 2 | 各台官方广播节目表 | 2026-11-28 实验记录；官网仅给占位或未公布分时编排时留空 |
| `radio-jilin` | 吉林广播 | 已接入 | 8/8 | 2 | 各台官方广播节目表 | 2026-11-28 实验记录；官网仅给占位或未公布分时编排时留空 |
| `radio-korea` | 韩国广播 | 已接入 | 8/8 | 2 | 各台官方广播节目表 | 2026-11-28 实验记录；官网仅给占位或未公布分时编排时留空 |
| `radio-beijing` | 北京广播 | 无官方节目单 | — | — | — | 目录仅提供广播线路 |
| `radio-tianjin` | 天津广播 | 无官方节目单 | — | — | — | 目录仅提供广播线路 |
| `radio-shanghai` | 上海广播 | 无官方节目单 | — | — | — | 目录仅提供广播线路 |
| `radio-chongqing` | 重庆广播 | 无官方节目单 | — | — | — | 目录仅提供广播线路 |
| `radio-heilongjiang` | 黑龙江广播 | 无官方节目单 | — | — | — | 目录仅提供广播线路 |
| `radio-anhui` | 安徽广播 | 无官方节目单 | — | — | — | 目录仅提供广播线路 |
| `radio-jiangxi` | 江西广播 | 无官方节目单 | — | — | — | 目录仅提供广播线路 |
| `radio-shandong` | 山东广播 | 无官方节目单 | — | — | — | 目录仅提供广播线路 |
| `radio-henan` | 河南广播 | 无官方节目单 | — | — | — | 目录仅提供广播线路 |
| `radio-hunan` | 湖南广播 | 无官方节目单 | — | — | — | 目录仅提供广播线路 |
| `radio-hainan` | 海南广播 | 无官方节目单 | — | — | — | 目录仅提供广播线路 |
| `radio-guizhou` | 贵州广播 | 无官方节目单 | — | — | — | 目录仅提供广播线路 |
| `radio-yunnan` | 云南广播 | 无官方节目单 | — | — | — | 目录仅提供广播线路 |
| `radio-guangxi` | 广西广播 | 无官方节目单 | — | — | — | 目录仅提供广播线路 |
| `radio-xizang` | 西藏广播 | 无官方节目单 | — | — | — | 目录仅提供广播线路 |
| `radio-ningxia` | 宁夏广播 | 无官方节目单 | — | — | — | 目录仅提供广播线路 |
| `radio-xinjiang` | 新疆广播 | 无官方节目单 | — | — | — | 目录仅提供广播线路 |
| `radio-national` | 全国广播 | 无官方节目单 | — | — | — | 目录仅提供广播线路 |
| `radio-mainland-other` | 大陆其他广播 | 无官方节目单 | — | — | — | 目录仅提供广播线路 |
<!-- epg-status:end -->


## 不做对外发布

2026-09-25 评估过「像内置台标一样，把节目单公开给别人用」（GitHub Actions 定时跑 `build-epg`，推到单独分支，走 jsDelivr 对外）。结论：**不做**，口子留着。

- **实测**：同一个 `scripts/probe-epg.mjs` 在本机和 GitHub Actions（美国凤凰城，微软 Azure 机房）各跑一次。245 个模块频道里，本机 230 个有当天节目、0 失败；GitHub 只有 198 个、40 个失败。
- **海外被挡的**：山西（16 路，403 / 410）、江苏（10 路，连接失败）、新疆（7 路，403）、云南（4 路，403），深圳偶发 1 路（上面的 245 / 198 / 40 当时还含后来移除的大爱 2 路，Cloudflare 拦机房 IP）。都是按地域拦截，不是临时故障。这几省的卫视央视频能补上，丢的是省内地方频道。咪咕、央视网的节目单接口在海外正常。
- **为什么不做**：
  - iptv 用户各自的 `/playback.xml` 本来就全（本机 230 个），对外那份只服务不用 iptv 的人。
  - 放在海外 CI 上永远缺那几省，要补全就得常开一台大陆机器、存推仓库的令牌。
  - 一公开就成了别人的依赖，断更、缺台都会找上门，等于自己当 erw。
  - 台标能公开是因为它是静态文件、没有地域限制；节目单每天要重取，受地域限制。
- **留着的口子**：想要一份 XMLTV 的跑 `node scripts/build-epg.mjs`；部署了 iptv 的直接用自己实例的 `/playback.xml`。以后要重新评估，先在目标环境跑 `node scripts/probe-epg.mjs --md 结果.md` 对比覆盖。

## 已知短板与后续

- **零点后的空档**：多数省台官方只发当天的节目单（上表「天数」为 1 的），零点后到下一轮更新（默认 8 小时，从服务启动时起算、不对齐零点）前，这些频道没有新一天的节目单——2026-11-04 07:20 作者实例 37 个频道只有前一天的节目，用户反馈成「节目单经常更新失败」。同日起每天北京时间 00:10 额外跑一次完整更新（`utils/dailyEpgRefresh.js`，00:10 之后已重新生成过就跳过；00:00～00:10 之间生成完的那轮不算，那时取的多半还是前一天）。河南发得更晚：当天 07:26～08:31 每 5 分钟查一次，13 台都是空表（`update_id` 0、`isprograms` 0）；前一天那份每条带回看录像地址，是整天成批发的，不是边播边出，几点发还没测到。00:10 那轮取不到河南，要等之后的 8 小时那轮。咪咕（含走央视网的 CCTV 各台）原先也只取当天，零点后一百来个频道同时断档，2026-09-26 改为取今天与明天（两家接口明天的都已排好）。
- **未调研**：没有了。北京、四川的电视频道都要部署者登录后才出现，2026-09-25 查过：北京取央视网，四川官网与 App 都没有节目单。

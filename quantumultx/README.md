# Quantumult X 个人配置

本目录存放 Quantumult X 的**个人自定义规则**。所有手写的分流 / 重写规则集中在此，
通过 GitHub Raw 地址以「远程资源」方式被 Quantumult X 引用，实现一处修改、多端同步。

## 目录结构

```
quantumultx/
├── check.mjs                # 配置/资源校验与重复检测脚本（无第三方依赖）
└── rules/
    ├── OwnFilter.list     # 个人自定义分流规则（[filter_remote] 引用）
    ├── OwnRewrite.snippet # 个人自定义重写规则 + MITM 主机名（[rewrite_remote] 引用）
    └── ToAdvertise.conf   # 「去开屏广告」上游副本，已修复失效子资源与异常规则
```

`ToAdvertise.conf` 复制自上游 `weiyesing/QuantumultX` 的 `To advertise.conf`，注释掉了全部裸 URL 子资源引用（QX 会报 `Invalid Line`），修复了 1 条缺少 `url` 动作的 alicdn 规则，将 2 条指向已 404 上游脚本（`bilibili_plus.js`、`famijia_checkin.js`）的规则改为 `reject-200`，并移除了与启用中的早序资源完全重复的 2 条规则（`weixin110…newredirectconfirmcgi` 归「微信解锁被屏蔽的URL」，`mp.weixin.qq.com/mp/getappmsgad` 归「微信小程序去广告」）；QX 中以 `opt-parser=false` 引用本仓库地址。

`OwnFilter.list` 只保留远程清单未覆盖或与其目标冲突的显式规则：基础设施直连、显式业务直连、按业务指定策略组。经 2026-12-31 全量比对，`live.com`、`schwab.com`、`cloudflare.com` 虽在远程清单中存在，但远程均走代理，与直连意图冲突，因此保留在个人规则中。`OwnRewrite.snippet` 的规则与启用中的远程重写无正则重复。

### 资源分层约定

- `[filter_local]`：仅 `final, 全球加速` 与敏感 IP 直连。
- `[filter_remote]` 顺序：个人分流 → 规则修正（Unbreak）/国内网站（ASN.China）→ 广告拦截（AdRules + fmz200，实测仅 38% 重合，AdRules 负责域名级、fmz200 负责 App/小程序内广告域名）→ 按应用分流 → 全球加速。
- `filterFix` 已停用：与 Unbreak 重复且含 `proxy` 规则；`神机重定向` 已停用：与 `safe-direct` 的 `(g|google).cn` 重定向完全重复。
- 一个 App 只归属一个重写资源；`ToAdvertise.conf` 中被独立模块覆盖的规则直接删除，不再保留重复项。
- `[mitm] hostname` 只写启用重写资源未声明的条目：`*.snssdk.com`、`*.byteimg.com`（番茄规则通配匹配而上游只声明 `gurd.snssdk.com`）、`*.openrouter.ai`；其余由资源自行声明。

### 校验脚本

```bash
node quantumultx/check.mjs                 # 默认读取 iCloud 中的 Mac 配置
node quantumultx/check.mjs --verbose       # 输出重复规则明细
node quantumultx/check.mjs /path/to.conf   # 指定配置文件
```

脚本检查启用与禁用资源的抓取状态、HTML/404 返回、过滤规则类型与策略名、重写动作与正则、子资源脚本可达性与 JS 语法、跨资源重复规则/重写/脚本、`[mitm]` 冗余主机名；有错误时退出码为 1。本仓库资源的 URL 自动读取工作区文件，便于推送前校验。

## 引入方式

在 Quantumult X 配置文件（`设置 → 配置文件 → 编辑`）中：

```
[filter_remote]
https://raw.githubusercontent.com/oxyuan/scripts/main/quantumultx/rules/OwnFilter.list, tag=个人分流, update-interval=86400, opt-parser=false, enabled=true

[rewrite_remote]
https://raw.githubusercontent.com/oxyuan/scripts/main/quantumultx/rules/OwnRewrite.snippet, tag=个人重写, update-interval=86400, opt-parser=false, enabled=true
```

> ⚠️ 两条个人资源都建议放在各自区块的**首行**。Quantumult X 的分流 / 重写均按
> 加载顺序匹配，靠前的规则优先生效，个人规则置顶才能覆盖第三方规则资源。
>
> ⚠️ `opt-parser=false`：本仓库文件已是 Quantumult X 原生格式，无需资源解析器转换。

## 策略组（`[policy]`）

策略组无法通过远程资源下发，只能写在 Quantumult X 配置文件的 `[policy]` 段（本地维护）。
本仓库规则引用以下策略组名，名称必须与配置文件完全一致：

| 策略组 | 类型 | 说明 |
| --- | --- | --- |
| `代理选择` | static | **通用代理出口**。`OwnFilter.list` 中所有“需要走代理”的业务域都指向它，不再使用内置 `proxy` |
| `优质节点` | url-latency-benchmark | **国际媒体专用**。只保留 `xttlove` 的 `US02`–`US04`（排除 0.20x 的 `US01` 与 2.00x 的 `US05/06`）；`Streaming.list`、TikTok 与 `hanime1.me` 指向此组 |
| `自动选择` / 地区组（香港/台湾/日本/狮城/美国） | url-latency-benchmark | 正则统一加 `(?!\d{2}-)` 排除 `g.yydgcs.com` 节点，只用 `xttlove` 节点延迟择优 |
| `全球加速` / `国际媒体` | static | 既有业务分流组；`国际媒体` 默认出口改为 `优质节点`；`final` 指向 `全球加速`（原 `兜底分流` 候选与 `全球加速` 相同，已合并；`🎯 全球直连` 无引用已删除） |

```ini
[policy]
# 通用代理出口：默认跟「自动选择」（延迟择优，节点挂掉自动换），也可在 QX 策略页手动改为任一节点/组
static=代理选择, 自动选择, 香港节点, 台湾节点, 日本节点, 狮城节点, 美国节点, Malaysia, direct, img-url=https://raw.githubusercontent.com/Koolson/Qure/master/IconSet/Color/Proxy.png

# 自动选择：排除 g.yydgcs 节点（节点名以两位数字- 开头）与提示节点，只留 xttlove
url-latency-benchmark=自动选择, server-tag-regex=^(?!(\d{2}-|.*(网易|墨鱼|HK|Traffic|ExpireDate|剩余|重置|到期|官网|订阅|客户端|流量|套餐|请下载|网站访问地址))).*$, check-interval=900, tolerance=100, alive-checking=false

# 地区组：同样以 (?!\d{2}-) 排除 g.yydgcs
url-latency-benchmark=美国节点, server-tag-regex=^(?!\d{2}-)(?=.*(美|US|(?i)States|American))(?!.*(港|台|日|韩|新)).*$, check-interval=300, tolerance=100, alive-checking=false

# 国际媒体专用：只留 xttlove US02-04
url-latency-benchmark=优质节点, server-tag-regex=^(?!\d{2}-).*US0[234]$, check-interval=300, tolerance=50, alive-checking=false
```

> ⚠️ `g.yydgcs.com` 的节点入口域名由机场 DoH `https://dns.cmfro.com/dns-query` 解析（当前返回 `183.36.34.112`），公共 DNS 返回的轮换 IP 不可达；Quantumult X 解析节点域名时不读取 `[dns]`，因此该订阅在本地配置中追加 `#replace=adakv1-[a-z0-9]%2B%5C.shzxvgs%5C.com@183.36.34.112&cert=1` 并启用 `opt-parser=true`（`cert=1` 防止解析器把 `tls-verification` 降为 `false`）。机场更换入口时需同步修改该 IP。

> ⚠️ `g.yydgcs.com` 的 46 个节点共用同一入口 IP，QX 对其多节点测速随机误判，进入 `url-latency-benchmark` 或 `available` 组会在几秒内反复切换节点、持续弹出「可用节点切换」通知。所有自动策略组必须用 `(?!\d{2}-)` 排除其节点（节点名 `01-Hong Kong` … `23-India-Trojan` 均以两位数字加 `-` 开头），该订阅节点只保留作手工备选。

> ⚠️ 不要用内置 `proxy` 写分流规则：`proxy` 固定指向「主界面当前选中的单个节点」，
> 该节点不可用时流量直接断掉，且与业务语义无关。需要固定走某个出口时，新增/修改策略组，
> 让规则指向策略组，再由策略组决定出口。

## 生效范围说明

- `[filter_local]` 中只保留 `final, 全球加速`（Quantumult X 要求兜底策略必须存在于本地）
  以及**敏感规则**（见下节）。
- `[rewrite_local]`、`[mitm] hostname` 中的个人规则已全部迁移至本目录。
- 局域网 / 保留地址的 `ip-cidr` 直连规则放在 `OwnFilter.list` 中统一维护。

## 敏感信息

以下内容**只存在于本地 Quantumult X 配置文件**（`[filter_local]`），不进入本仓库：

- 自建服务器 / VPS 的公网 IP（及任何私人 IP、内网网段、主机名）
- 订阅链接中的 token、节点密码、私钥

判断标准：一旦泄漏会暴露「我是谁 / 我的服务器在哪 / 我的凭据」的内容，一律不入库。
本仓库的规则文件因此可以安全公开，clone 者按需自行补充。

```ini
[filter_local]
ip-cidr, <自建服务器 IP>/32, direct   # 代理节点封禁 22 端口，SSH 必须直连
final, 全球加速
```


## 更新流程

在本仓库的 `scripts` 目录下执行：

```bash
node quantumultx/check.mjs
git add quantumultx/
git commit -m "chore(quantumultx): update own rules"
git push
```

Quantumult X 端在 `设置 → 分流 / 重写 → 规则资源 → 全部更新` 拉取最新规则。

> ⚠️ 提交信息中同样不要出现 IP、域名、token——它和文件内容一样会留在公开的提交历史里。

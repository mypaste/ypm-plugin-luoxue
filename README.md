# 洛雪音源 · YesPlayMusic 插件

把 QQ 音乐的曲库接进 [YesPlayMusic](https://github.com/qier222/YesPlayMusic)，播放地址交给你填写的[洛雪音乐（LX Music）自定义音源](https://github.com/lyswhut/lx-music-desktop)解析。

- 搜索、封面、歌词走 QQ 音乐的公开接口，不需要登录；
- 设置里填一个在线音源索引（或多个音源直链），播放地址按列表逐个尝试洛雪音源（付费歌也能拿到），失败或超时自动换下一个，都答不上时再试 QQ 音乐给出的免费地址；
- 按 [YesPlayMusic 插件协议](https://github.com/qier222/YesPlayMusic/blob/main/docs/plugins.zh-CN.md)实现，`plugin.json` + 一个 ES module。

## 安装

在 MyPaste 音乐扩展的「插件」页粘贴仓库地址 `https://github.com/mypaste/ypm-plugin-luoxue` 安装，或者把整个目录放进 YesPlayMusic 的插件目录后在插件设置里启用。

## 配置

| 设置 | 说明 |
| --- | --- |
| 在线音源索引 / 直链 | 一个在线音源索引地址（txt / Markdown / JSON / HTML 页面，里面列出各音源的 `.js` 直链，例如 [pdone/lx-music-source](https://github.com/pdone/lx-music-source) 的 README），或多个 `.js` 直链（空格、中英文逗号、分号、换行分隔）。地址可以带 `https://gh-proxy.org/` 这类国内加速前缀。留空时只播放 QQ 音乐自己给出的免费地址。 |
| 音质 | `128k` / `320k` / `flac` / `flac24bit`，由音源支持的程度决定。 |

插件不内置、也不改写任何音源，只负责执行它。索引里的 `.js` 链接会自动去重（GitHub Raw、`github.com/blob`、jsDelivr 和 `gh-proxy.org` 等镜像链接算同一个音源）并按出现顺序编号。

**多音源自动切换**：播放时按列表顺序尝试，失败、超时或返回的地址探测不通（非 200/206/416）就换下一个；最近解析成功的音源会排到前面优先尝试，最近失败的 30 分钟内排到后面。

**缓存与镜像**：在线索引缓存 6 小时、音源脚本缓存 24 小时（刷新失败用旧缓存兜底）；GitHub Raw 直链与 `gh-proxy.org` 镜像互为备用，填镜像链接时直链也能回退。

**「发现」页音源管理**：侧边栏「发现 → 音源管理」把每个音源列成一个标签（`序号. 名称`，✅ 启用 / ⛔ 停用），点一下即可停用或重新启用，序号与「测试连接」一致。停用的音源播放时直接跳过。

**测试连接**：设置弹窗里的「测试连接」会测试所有启用的音源，只列出不通过的条目；初始化无响应或不支持 QQ 音乐的音源会自动在「发现」页停用，脚本下载失败（多半是网络抖动）只提示、不会停用。

## 它怎么工作

```
搜索 ──► QQ 音乐 client_search_cp      ──► Track（id = tx:<songmid>）
歌词 ──► QQ 音乐 fcg_query_lyric_new   ──► { lrc, translation }
播放 ──► 你填的音源（globalThis.lx）    ──► musicUrl ──► { url, type, quality }
```

`lx.js` 给音源脚本提供它需要的最小运行时：`on('request')`、`send('inited')`、`request(url, options, cb)` 与 `utils`（buffer、md5、randomBytes；`aesEncrypt`/`rsaEncrypt`/`zlib` 目前会明确报错）。脚本在这次调用里单独执行，调用结束即恢复全局状态；它拿不到文件系统、进程或宿主的任何其他能力。音源常常给出 `http://` 的 QQ CDN 地址，插件会把已知 CDN（`qq.com`、`gtimg.cn`、`music.126.net`、`kugou.com`、`kuwo.cn`、`migu.cn`）升成 `https://`；其他主机原样返回。

一次 `stream` 调用总预算约 42 秒、单个音源最多 30 秒（宿主上限 60 秒），超时也按失败处理并继续换下一个。

## 已知限制

- 洛雪音源只负责解析播放地址，不提供搜索；因此曲库固定在 QQ 音乐。
- 音源支持哪些平台由它自己声明。只支持网易云 / 酷狗的音源会在播放 QQ 歌曲时明确报「不支持 QQ 音乐」。
- 音源服务多由第三方维护，可能随时失效或限流。多个音源时会自动切换到能用的那个；全都失败时插件把失败原因转述到界面上。
- 宿主在安装时列出插件会访问的网络目的地。清单覆盖了主流音源索引里那批音源自己使用的 API 主机；如果某个音源调用清单以外的地址，宿主会拒绝这次请求，换用别的音源，或提 issue 把这个主机补进 `plugin.json`。
- 音源脚本最大 2 MiB；脚本里用到的 `lx.utils.crypto.aesEncrypt` / `rsaEncrypt` / `zlib` 尚未实现，会明确报错。
- 付费歌曲的免费地址为空，必须依赖音源。

## 测试

```sh
node test/run.mjs            # 联网：真实 QQ 搜索与歌词
node test/run.mjs --offline  # 只跑离线单元检查
```

自检覆盖 md5 向量、音源回调与 Promise 两种形态、不支持平台的报错、buffer 编解码，以及用假音源验证 `stream` 走音源；联网部分请求真实的 QQ 接口。插件也已在 go-quickjs 宿主运行时里跑过：真实音源（changqing、fish、helloworld、huanyin）解析出了可播放地址。

`node test/features.mjs` 是不联网的附加检查（`test/features.mjs`，全部用假的 `fetch` 和假的音源脚本）：在线索引解析与去重、多直链（中英文逗号）、音源自动切换与地址探测、直链 ↔ `gh-proxy` 镜像互备、发现页标签启停、测试连接自动停用，以及"下载失败不误停用"。

## 致谢

- [YesPlayMusic](https://github.com/qier222/YesPlayMusic) 与它的插件协议；
- [洛雪音乐](https://github.com/lyswhut/lx-music-desktop) 与自定义音源生态；
- [pdone/lx-music-source](https://github.com/pdone/lx-music-source) 收集的音源索引。

## 许可

MIT

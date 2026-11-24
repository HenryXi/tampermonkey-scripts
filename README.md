# Tampermonkey Scripts

个人油猴（Tampermonkey）脚本收藏仓库，用于存储和管理各类用户脚本。

## 脚本列表

| 脚本名称 | 适用网站 | 功能描述 |
|----------|----------|----------|
| [B站显示UP主粉丝数](scripts/bilibili-show-fans-count.user.js) | bilibili.com 首页、搜索页 | 在首页和搜索页每个视频卡片下方显示UP主的粉丝数 |
| [B站自定义播放页](scripts/bilibili-custom-play-page.js) | bilibili.com 视频播放页、列表播放页 | 新版播放页定制脚本：云端时间窗口、右侧推荐、结束页推荐、UP屏蔽、推荐缓存、禁用迷你播放器、非指定UP主乘法答题 |
| [B站历史记录BV导出](scripts/bilibili-history-export.user.js) | bilibili.com 历史记录页 | 自动分页读取全部可用观看历史，去重并导出BV号TXT文件 |
| [B站离线缓存播放](scripts/bilibili-offline-cache.user.js) | bilibili.com 视频播放页、列表播放页 | 播放时在后台按当前清晰度缓存视频，自动保存为本地 MP4（只保留最近一个），断网后可用系统播放器观看 |
| [B站课程隐藏购买提醒](scripts/bilibili-cheese-remove-toast.user.js) | bilibili.com 课程播放页 | 隐藏课程播放页的购买提醒弹窗 |
| [B站自定义首页](scripts/bilibili-custom-homepage.user.js) | api.bilibili.com 推荐接口 | 拦截推荐API，用自定义页面展示视频列表，过滤短视频并按时长排序 |
| [Mify Token 用量可视化](scripts/mify-token-quota-progress.user.js) | service.mify.mioffice.cn quota 接口 | 访问 quota 接口时，将 JSON 渲染为 token 用量进度和当月时间进度对比页面 |

## 使用方法

1. 安装 [Tampermonkey](https://www.tampermonkey.net/) 浏览器扩展
2. 点击脚本文件，选择"Raw"查看原始内容
3. Tampermonkey 会自动识别并提示安装

## B站播放云端控制

`scripts/bilibili-custom-play-page.js` 支持读取 Gitee 原始 JSON 控制播放时间窗口、推荐 UP 主和屏蔽 UP 主。非 `targetUpMids` 指定 UP 主的视频需要完成九九乘法题，播放前答题一次，之后每播放五分钟答题一次；答题页面会遮挡整个播放页，答对后自动继续播放：

1. 在 Gitee 新建一个 JSON 文件，例如 `bilibili.json`
2. 点击文件的「原始数据」，复制形如 `https://gitee.com/用户名/仓库/raw/master/bilibili.json` 的地址
3. 填入脚本顶部配置 `Config.cloudUrl`

推荐配置格式：

```json
{
  "playStartTime": "20:00:00",
  "playEndTime": "21:00:00",
  "message": "休息一下，稍后再看",
  "targetUpMids": ["326427334", "254463269"],
  "blockedUpMids": ["39977118", "1391326193"]
}
```

字段说明：

- `playStartTime` / `playEndTime`：每日允许播放的开始/结束时间，使用 24 小时制 `HH:mm:ss`
- `message`：当前时间不在播放时间窗口内时展示的提示文案
- `targetUpMids`：右侧自定义推荐视频使用的 UP 主 UID 列表，同时这些 UP 主的视频免除乘法答题
- `blockedUpMids`：访问这些 UP 主的视频时，播放器内显示“视频已下架”

只有 `playStartTime` 和 `playEndTime` 都是合法时间，且电脑当前时间不在该范围内时才会禁止播放；配置缺失、格式非法或云端请求失败时默认允许播放，并使用脚本内置的 `targetUpMids` 名单。

推荐视频会缓存到浏览器本地存储，有效期 12 小时；电脑重启后通常仍然保留，除非清理了浏览器站点数据、无痕模式数据或扩展数据。

## B站历史记录BV导出

安装 `scripts/bilibili-history-export.user.js` 后：

1. 登录 B 站并打开 `https://www.bilibili.com/history`
2. 点击页面右下角的「导出全部 BV」按钮
3. 脚本会以 500ms 间隔自动分页读取全部可用历史记录
4. 读取完成后下载 `bilibili-history-bvid-日期-时间.txt`

TXT 文件每行包含一个去重后的 BV 号，顺序为最近观看到更早观看。页面中的「今天」「昨天」「近一周」分组不会限制导出范围。

如果请求超时、网络失败、账号未登录或 B 站接口返回错误，脚本会立即停止并提示失败原因，不会下载不完整的文件。

## B站离线缓存播放

为什么保存成本地文件：断网后刷新页面，浏览器只会显示自己的“无法访问此网站”错误页，B 站页面和油猴脚本都不会运行。浏览器里的缓存（IndexedDB）只有 bilibili.com 的页面能读取，所以这时缓存虽然还在，却没有页面能把它取出来。保存成 MP4 文件后，不依赖浏览器也能观看。

安装 `scripts/bilibili-offline-cache.user.js` 后，打开视频播放页：

1. 脚本会在后台按当前播放的清晰度下载视频和音频，播放器右上角显示缓存进度
2. 下载完成后，脚本把音视频合并成一个 MP4，保存为下载目录下的 `bilibili-offline/latest.mp4`，同时写入 `latest.txt`，里面记录视频标题、地址和保存时间
3. 断网或刷新页面后打不开 B 站时，用系统播放器（QuickTime、IINA、VLC 等）打开 `latest.mp4` 观看
4. 如果下载到一半断网，脚本会先把已下载的部分保存为 `latest.mp4`，`latest.txt` 中会写明保存到了第几分钟；网络恢复后继续下载，下载完成后再用完整文件覆盖
5. 不刷新页面的情况下，断网后 B 站播放器的缓冲用完时会自动切换到离线缓存继续播放，网络恢复后点击「回到在线播放」即可切回

首次使用需要修改 Tampermonkey 设置，否则文件不会覆盖，而是保存成 `latest (1).mp4`、`latest (2).mp4`……：

1. 打开 Tampermonkey 管理面板 →「设置」，把顶部「配置模式」改为「高级」
2. 在「下载 BETA」中把「下载模式」设为「浏览器 API」，浏览器询问下载权限时选择允许
3. 在同一处的「白名单文件扩展名」中加入 `.mp4` 和 `.txt`（默认已包含的话可以跳过）
4. 关闭浏览器设置中的「下载前询问每个文件的保存位置」，否则每次保存都会弹窗

限制：

- 本地只保留最近一个视频：每次打开新视频、切换分 P 或切换清晰度，都会重新下载，下载完成后覆盖 `latest.mp4`
- 正在用系统播放器播放 `latest.mp4` 时，如果浏览器里又打开了其他视频，文件可能会被覆盖；断网后不要再打开新视频
- 如果在合并保存 MP4 的过程中切换到其他视频，前一个视频不会被保存
- 后台下载会额外占用一份带宽
- 不支持 DRM 加密的番剧、付费内容和 FLV 格式视频
- Tampermonkey 5.5.6232 之前的版本在覆盖文件时有 bug，请更新到最新版

## 目录结构

```
tampermonkey-scripts/
├── README.md       # 本说明文件
└── scripts/
    ├── bilibili-show-fans-count.user.js          # B站首页/搜索页显示UP主粉丝数
    ├── bilibili-custom-play-page.js              # B站新版播放页定制脚本
    ├── bilibili-history-export.user.js            # B站历史记录BV导出
    ├── bilibili-offline-cache.user.js            # B站离线缓存播放
    ├── bilibili-cheese-remove-toast.user.js      # B站课程播放页隐藏购买提醒
    ├── bilibili-custom-homepage.user.js          # B站自定义首页（拦截推荐API）
    └── mify-token-quota-progress.user.js         # Mify token 用量与当月时间进度可视化
```

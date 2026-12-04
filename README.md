# 华为运动健康 MCP

把华为运动健康网页端（`https://health.cloud.huawei.com/TrainingCamp`）里本人账号的运动、睡眠、身体指标抓下来，封装成本地 MCP Server，交给豆包等 AI 客户端做分析。

## 一、先说清楚它怎么拿到数据

华为没有开放给个人用的运动数据 API，App 里的数据只能通过**已登录的账号会话**访问。所以本项目的做法是：

1. 用 Puppeteer 拉起本机 Edge（独立配置目录 `data/edge-profile`，不碰你日常用的浏览器配置）；
2. 你在窗口里登录一次（扫码或账号密码）。**登录后窗口不会被关掉**，程序只是断开连接；下次运行会直接复用这个窗口，不会再弹新的；
3. 登录后，程序不靠解析网页表格，而是直接调用页面自己用的数据接口（登录会话里的 Bearer token），拿原始 JSON：
   - `activityRecord:query` → 逐条运动记录（含类型码、距离、时长、心率、步频、步幅、海拔、训练负荷）
   - `healthRecords/periodStatistics` → 逐日睡眠（时长、得分、深睡、REM、HRV）
   - `sampleSet/periodStatistics` → 跑力、乳酸阈、训练负荷、静息心率、体重
4. 结果落到 `data/health-cache.json`，再由 MCP 工具以结构化 JSON 形式交给 AI。

**没有**调用任何第三方接口，**没有**保存账号密码，抓取的就是你登录后自己在网页上能看到的数据。

## 二、一键运行

环境要求：Node.js 18+（建议官网安装包）、Edge 或 Chrome。依赖版本已在 `package.json` 精确锁定。

双击 `start.bat`：

- 自动找到本机 Node（优先 PATH，其次常见安装目录）；
- 首次运行自动 `npm install`；
- 打开 Edge → 登录华为账号 → 自动抓取最近 24 个月 → 生成 TXT 报告并复制到桌面。

**关键行为**：抓取结束后浏览器窗口保持打开，不会自己退出。窗口里保持登录态，下次双击 `start.bat` 会直接复用，不用再登录。

跑完产物：

| 文件 | 内容 |
| --- | --- |
| `data/health-cache.json` | 结构化全量缓存（MCP 工具的数据源） |
| `data/华为运动健康数据_YYYY-MM-DD.txt` | 人类可读报告 |

抓取月数可在 `start.bat` 里改 `--months 24`。

## 三、命令行（调试用）

```bat
node src\cli.js sync --months 24      :: 登录 + 抓取 + 生成报告
node src\cli.js status                :: 看缓存里有几条数据
node src\cli.js list --type 户外跑步   :: 按类型列记录
node src\cli.js sleep                 :: 看睡眠（夜间/小睡分开）
node src\cli.js export --out D:\a.txt  :: 只导出 TXT

node src\cli.js onboard               :: 交互式首次建档（4 批 15 题，随时可中断续答）
node src\cli.js onboard --status      :: 只看进度与必答缺口
node src\cli.js onboard --reset       :: 清空重问
node src\cli.js onboard --finish      :: 不问答，直接尝试建档
```

`onboard` 不依赖 `node_modules`，`npm install` 之前就能跑（只读缓存文件，不碰浏览器）。

## 四、接进豆包

`mcp-config.json` 就是现成的 MCP 配置片段，形如：

```json
{
  "mcpServers": {
    "huawei-health": {
      "command": "<node.exe 绝对路径>",
      "args": ["<项目路径>\\src\\mcp-server.js"],
      "cwd": "<项目路径>"
    }
  }
}
```

- 如果你的豆包 PC 端支持「自定义 MCP / MCP 服务器」，把这段粘进 MCP 配置文件（或设置里的 MCP 面板）即可，重启后能直接对话调用。
- 如果当前版本不支持自定义 MCP，还有两条等价路径：
  1. 直接在会话里让 AI 调用本项目的 CLI（`node src\cli.js ...`），效果一样；
  2. 用支持 MCP 的客户端（Claude Desktop、Cursor、Cherry Studio 等）连这个 server。

## 五、MCP 工具清单

| 工具 | 作用 |
| --- | --- |
| `hw_status` | 缓存状态：时间范围、条数、最近同步时间 |
| `hw_sync` | 打开浏览器登录并抓取（参数 `months`） |
| `hw_activities` | 运动记录查询（`from` / `to` / `sport` / `limit`） |
| `hw_monthly_summary` | 按月汇总：次数、公里、时长、配速、心率、步频、步幅、负荷 |
| `hw_sport_summary` | 按运动类型汇总 |
| `hw_sleep` | 睡眠记录（夜间 / 零星小睡分列）+ 近 4 周均值 |
| `hw_metrics` | 静息心率、HRV、摄氧量、跑力、乳酸阈、训练负荷、训练指数 |
| `hw_export_txt` | 生成 TXT 报告 |
| `hw_onboarding_state` | 首次接入问卷：4 批 15 题、已答/未答、必答缺口、下一批编号、设备侧已推得的基线 |
| `hw_onboarding_save` | 暂存一批答案（`data/onboarding.pending.json`，跨轮次与客户端重启都保留） |
| `hw_profile_finalize` | 必答项齐了落盘 `data/athlete-profile.json`，返回档案、可选用的 `setup-profile` 命令与后续动作顺序 |
| `hw_profile` | 读取已建好的跑者档案 |

> 首次接触一位跑者时，别直接开始问；先读 `ONBOARDING.md`——问的顺序、一次问几题、答不上来怎么处理、答完先做什么，都写在那边。MCP 工具只负责暂存、校验和落盘。

## 六、两个关键口径

**睡眠**：`nightMin` 只装夜间睡眠，`napMin` 只装白天零星小睡，**永不合并**。华为训练营的睡眠接口只返回每日一条睡眠记录（夜间睡眠）；零星小睡该接口不返回，因此 `napMin` 记为 `null`（附 `napSource: "not-provided-by-api"`），**不写成 0**，也不与夜间睡眠相加。`metrics.sleep4w.avgNightMin` 同样注明"不含零星小睡"。

**运动类型**：华为原始名（`rawType`）经 `src/sport-map.js` 归一化为：

`outdoor_run` 户外跑步 / `track_run` 操场跑步 / `indoor_run` 室内跑步 / `outdoor_ride` 户外骑行 / `indoor_ride` 室内骑行 / `strength` 力量训练 / `hiking` 登山 / `pool_swim` 泳池游泳 / `open_water_swim` 开放水域游泳 / `walk` 步行 / `other`

歧义词有兜底规则："室内 + 跑"归室内跑步，"操场/田径场"归操场跑步，"开放水域/公开水域"归开放水域游泳，不会把骑行混进跑步。

## 七、已知限制

1. 网页端「运动记录」按月懒加载，某个月偶尔会出现表格未渲染完就读到空行的情况，程序会重试 3 次；仍为空则该月只保留月度汇总。
2. 微信/华为网页端不提供逐日睡眠明细，只能拿到最新一天 + 近 4 周均值。要逐日数据得在 App 内看，或在华为账号隐私中心申请数据副本。
3. 每次抓取约 1-2 分钟（24 个月），抓完窗口保持打开，不会自动退出。
4. 会话过期后重跑一次 `start.bat`，在窗口里重新登录即可。

## 八、合规提醒

只抓自己账号的数据；抓取频率别太高，避免对华为服务造成压力；数据只存本地 `data/` 目录，不上传任何地方。

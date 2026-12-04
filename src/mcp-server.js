#!/usr/bin/env node
/**
 * 华为运动健康 MCP Server（stdio）
 *
 * 暴露给 AI 客户端（豆包 / Claude / Cursor 等）的工具：
 *   hw_status          查看本地缓存状态
 *   hw_sync            打开浏览器登录并抓取数据（可指定月数）
 *   hw_activities      查询运动记录（日期范围 + 运动类型）
 *   hw_monthly_summary 按月汇总
 *   hw_sport_summary   按运动类型汇总
 *   hw_sleep           睡眠记录（夜间 / 零星小睡分开）
 *   hw_metrics         身体与能力指标
 *   hw_export_txt      生成 TXT 报告
 */
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');

const { runSync, loadCache } = require('./huawei');
const { exportReport } = require('./report');
const { normalizeSport, SPORT_TYPES } = require('./sport-map');
const { CACHE_FILE } = require('./config');
const { getState, saveAnswers, finalize, getProfile } = require('./onboarding');

const server = new McpServer({ name: 'huawei-health', version: '1.0.0' });

function text(obj) {
  return { content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] };
}

const sportHint = SPORT_TYPES.map((t) => `${t.name}(${t.code})`).join('、');

server.registerTool(
  'hw_status',
  {
    title: '查看华为健康数据缓存状态',
    description: '返回本地已缓存的数据范围、条数与最近同步时间。不发起网络请求。',
    inputSchema: {},
  },
  async () => {
    const c = loadCache();
    const acts = c.activities || [];
    return text({
      syncedAt: c.syncedAt,
      activityCount: acts.length,
      monthCount: (c.months || []).length,
      sleepDays: (c.sleep || []).length,
      earliest: acts.length ? acts[acts.length - 1].date : null,
      latest: acts.length ? acts[0].date : null,
      cacheFile: CACHE_FILE,
    });
  }
);

server.registerTool(
  'hw_sync',
  {
    title: '登录并抓取华为运动健康数据',
    description:
      '抓取华为运动健康数据并写入本地缓存。若浏览器窗口已登录则直接复用（不会再弹新窗口、也不会自动关闭），否则会打开窗口等待用户登录。抓取完成后建议再调用其他查询工具。',
    inputSchema: {
      months: z.number().int().min(1).max(60).optional().describe('向前抓取的月数，默认 24'),
    },
  },
  async ({ months }) => {
    const summary = await runSync({ maxMonths: months || 24 });
    const txt = exportReport(loadCache());
    return text({ ...summary, report: txt });
  }
);

server.registerTool(
  'hw_activities',
  {
    title: '查询运动记录',
    description: `按日期范围与运动类型查询运动记录。运动类型可用中文名，如：${sportHint}。日期格式 YYYY-MM-DD。`,
    inputSchema: {
      from: z.string().optional().describe('开始日期 YYYY-MM-DD'),
      to: z.string().optional().describe('结束日期 YYYY-MM-DD'),
      sport: z.string().optional().describe('运动类型，中文名或编码，如「户外跑步」「pool_swim」'),
      limit: z.number().int().min(1).max(500).optional().describe('最多返回条数，默认 200'),
    },
  },
  async ({ from, to, sport, limit }) => {
    const c = loadCache();
    let list = c.activities || [];
    if (from) list = list.filter((a) => a.date >= from);
    if (to) list = list.filter((a) => a.date <= to);
    if (sport) {
      const want = normalizeSport(sport);
      list = list.filter((a) => a.sportCode === want.code);
    }
    const n = limit || 200;
    return text({
      matched: list.length,
      returned: Math.min(list.length, n),
      activities: list.slice(0, n),
    });
  }
);

server.registerTool(
  'hw_monthly_summary',
  {
    title: '按月汇总运动量',
    description: '返回每个自然月的次数、总距离、总时间、平均配速、平均心率、平均步频、平均步幅、总负荷。',
    inputSchema: {
      fromMonth: z.string().optional().describe('起始月份 YYYY-MM'),
      toMonth: z.string().optional().describe('结束月份 YYYY-MM'),
    },
  },
  async ({ fromMonth, toMonth }) => {
    const c = loadCache();
    let list = c.months || [];
    if (fromMonth) list = list.filter((m) => m.month >= fromMonth);
    if (toMonth) list = list.filter((m) => m.month <= toMonth);
    return text({ months: list });
  }
);

server.registerTool(
  'hw_sport_summary',
  {
    title: '按运动类型汇总',
    description: '把记录按归一化后的运动类型（操场跑步/户外跑步/户外骑行/室内跑步/室内骑行/力量训练/登山/泳池游泳/开放水域游泳等）分组统计。',
    inputSchema: {},
  },
  async () => {
    const c = loadCache();
    const map = new Map();
    for (const a of c.activities || []) {
      const cur = map.get(a.sportCode) || { code: a.sportCode, name: a.sportName, count: 0, distanceKm: 0, durationSec: 0 };
      cur.count += 1;
      cur.distanceKm = +(cur.distanceKm + (a.distanceKm || 0)).toFixed(2);
      cur.durationSec += a.durationSec || 0;
      map.set(a.sportCode, cur);
    }
    return text({
      types: SPORT_TYPES.map((t) => map.get(t.code)).filter(Boolean),
      note: 'rawType 保留华为原始名称，sportCode 为归一化编码',
    });
  }
);

server.registerTool(
  'hw_sleep',
  {
    title: '查询睡眠数据',
    description:
      '返回逐日睡眠记录。夜间睡眠（nightMin）与零星小睡（napMin）是两条独立数据，绝不合并；totalMin 仅在有睡眠时长数据时等于两者之和。接口未返回小睡时 napMin 为 0，程序不会把夜间睡眠当作小睡，也不会把小睡计入夜间。另含近 4 周平均睡眠得分与平均夜间睡眠时长。',
    inputSchema: {
      from: z.string().optional().describe('开始日期 YYYY-MM-DD'),
      to: z.string().optional().describe('结束日期 YYYY-MM-DD'),
    },
  },
  async ({ from, to }) => {
    const c = loadCache();
    let list = c.sleep || [];
    if (from) list = list.filter((s) => s.date >= from);
    if (to) list = list.filter((s) => s.date <= to);
    return text({
      records: list,
      avg4w: (c.analysis && c.analysis.sleep4w) || null,
      note: '逐日数据来自华为训练营睡眠接口；当前接口只返回夜间睡眠时长，零星小睡如接口未提供则为 0，两者不会互相合并或串用',
    });
  }
);

server.registerTool(
  'hw_metrics',
  {
    title: '查询身体与能力指标',
    description: '返回静息心率、睡眠 HRV、体重、最大摄氧量、跑力指数、乳酸阈、训练负荷、负荷趋势、训练/体能/疲劳指数等。',
    inputSchema: {},
  },
  async () => {
    const c = loadCache();
    const d = c.dashboard || {};
    const a = c.analysis || {};
    return text({
      restingHR: d.restingHR,
      restingHRRange: d.restingHRRange,
      sleepHRV: d.sleepHRV,
      weightKg: d.weightKg,
      vo2maxRange: a.vo2maxRange,
      vo2max: a.vo2max ?? (c.metrics && c.metrics.vo2max) ?? null,
      runningAbility: a.runningAbility,
      runningGrade: a.runningGrade,
      lactateThreshold: a.lactateThreshold,
      trainingLoad4w: a.trainingLoad4w,
      loadTrend7d: a.loadTrend7d,
      loadRecommend: a.loadRecommend,
      trainingIndex: a.trainingIndex,
      sleep4w: a.sleep4w,
      syncedAt: c.syncedAt,
    });
  }
);

server.registerTool(
  'hw_export_txt',
  {
    title: '导出 TXT 报告',
    description: '把缓存数据整理成人类可读的 TXT 文件（指标、月汇总、类型统计、逐条明细）。',
    inputSchema: {
      outPath: z.string().optional().describe('输出路径，默认写到项目 data 目录'),
    },
  },
  async ({ outPath }) => {
    const p = exportReport(loadCache(), outPath);
    return text({ ok: true, file: p });
  }
);

// ---------------------------------------------------------------- 首次接入引导（建档）

server.registerTool(
  'hw_onboarding_state',
  {
    title: '查看首次接入问卷状态',
    description:
      '返回 4 个批次共 15 个问题（含「为什么问」）、每题是否已答、必答缺口、下一批编号，以及从华为缓存里已经推得的基线（体重/静息心率/HRV/跑力/近月跑量）。' +
      '首次接触跑者先调这个，照 nextBatchId 那一批一次问 3–4 题；已答的不重复问。reset=true 清空重来。',
    inputSchema: {
      reset: z.boolean().optional().describe('清空暂存答案重新开始'),
    },
  },
  async ({ reset }) => text(getState({ reset }))
);

server.registerTool(
  'hw_onboarding_save',
  {
    title: '暂存一批问卷答案',
    description:
      '把这一批问到的答案暂存到 data/onboarding.pending.json（跨轮次保留，客户端重启也不丢）。' +
      '只传本次真正问到的字段，没问的不要传；答不上来的传 null 或「不知道」，会记入 unknown，绝不代填数字。' +
      '一次传错任一字段则整批不写入并返回 errors。',
    inputSchema: {
      age: z.union([z.number(), z.string(), z.null()]).optional().describe('年龄，整数；不知道传 null'),
      sex: z.union([z.string(), z.null()]).optional().describe('male / female（男 / 女也认）；不知道传 null'),
      device: z.union([z.string(), z.null()]).optional().describe('设备型号，如「华为 Watch GT Runner」'),
      wearAtNight: z.union([z.string(), z.null()]).optional().describe('always / sometimes / never'),
      hrMax: z.union([z.number(), z.string(), z.null()]).optional().describe('实测最大心率 bpm；只有估算就留空或传 null'),
      hrMaxSource: z.union([z.string(), z.null()]).optional().describe('measured / lab_test / estimated / unknown'),
      rhrBasis: z.union([z.string(), z.null()]).optional().describe('watch_night / manual_morning / both / unknown'),
      pb: z
        .union([
          z.object({
            fiveK_s: z.union([z.number(), z.null()]).optional().describe('5K 最好成绩秒数'),
            tenK_s: z.union([z.number(), z.null()]).optional().describe('10K 最好成绩秒数'),
            half_s: z.union([z.number(), z.null()]).optional().describe('半马秒数'),
            full_s: z.union([z.number(), z.null()]).optional().describe('全马秒数'),
          }),
          z.null(),
        ])
        .optional()
        .describe('已换算成秒的 PB；一项都没有就传 null，换算不了用 pbRaw'),
      pbRaw: z.union([z.string(), z.null()]).optional().describe('PB 的原始说法，如「5K 19:30，半马 1:32」'),
      injury: z.union([z.array(z.string()), z.null()]).optional().describe('伤痛/体态问题，可多项；没有传 ["none"]'),
      goalPrimary: z.union([z.string(), z.null()]).optional().describe('5k / 10k / half_marathon / marathon / other'),
      raceDate: z.union([z.string(), z.null()]).optional().describe('目标比赛日期 YYYY-MM-DD，未定传 null'),
      timeTarget: z.union([z.number(), z.string(), z.null()]).optional().describe('目标完赛秒数，或「2:59:00」'),
      daysPerWeek: z.union([z.number(), z.string(), z.null()]).optional().describe('每周能跑几天，1–7'),
      maxSessionMin: z.union([z.number(), z.string(), z.null()]).optional().describe('单次最长可用时间（分钟）'),
      aggression: z.union([z.string(), z.null()]).optional().describe('conservative / balanced / aggressive'),
      methodology: z.union([z.string(), z.null()]).optional().describe('ai_adaptive / polarized_80_20 / daniels_vdot / norwegian_singles / beginner_base'),
      tone: z.union([z.string(), z.null()]).optional().describe('encouraging_data / concise_direct / analytical_mentor / strict_coach'),
      restGate: z.union([z.string(), z.null()]).optional().describe('active_recovery_first / conservative_rest'),
      outputForm: z.union([z.array(z.string()), z.null()]).optional().describe('txt_report / chat_qna / weekly_report / plan_table，可多选'),
      notes: z.union([z.string(), z.null()]).optional().describe('跑者自己补充的任何说明'),
    },
  },
  async (answers) => text(saveAnswers(answers))
);

server.registerTool(
  'hw_profile_finalize',
  {
    title: '建档：把问卷落成 athlete-profile.json',
    description:
      '必答项（年龄、性别、最大心率来源、目标赛事、每周天数）齐了才写 data/athlete-profile.json；缺项则拒绝并返回 missing 与 nextBatchId。' +
      '成功后返回 profile 本体、可直接执行的 coach_tools.py setup-profile 命令、以及接下来该做的动作顺序（同步 → 基线评估 → 第一周草案）。',
    inputSchema: {},
  },
  async () => text(finalize())
);

server.registerTool(
  'hw_profile',
  {
    title: '读取已建好的跑者档案',
    description: '返回 data/athlete-profile.json 的内容；未建档时返回 null。新会话开始时用它接续，不必重问。',
    inputSchema: {},
  },
  async () => text({ profile: getProfile() })
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((e) => {
  console.error('MCP server 启动失败：' + e.message);
  process.exit(1);
});

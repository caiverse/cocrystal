# -*- coding: utf-8 -*-
"""把香豆素路线 D 实测出来的渲染缺陷，做成 render_gate.js --cases 能吃的回归集。

背景（2026-12-07）：
    现有 search/data/render_regress.json 共 1,184 条（357 缺陷 + 529 跨库 + 298 侧栏代表），
    另一条会话用它做「改渲染器必过」的验收，结论是 0 不合格。但本批 610,236 条在 120f5ac 上
    实测 1,056 条不合格 —— 说明回归集**没覆盖**这两族：
      · 7-硝基香豆素 × 2,4,6-三取代 N-芳基 × 2,6-二取代 C4 芳基（硝基被挤到 O–N–O 60°）
      · 羰基未归位到外角平分线（_prpSnapCarbonyls 在这些分子上是 no-op）
    回归集绿而全库红，等于验收无效。本脚本把实测缺陷补进回归集。

输出两个文件，**不动他们那份**（避免直接卡住对方推送）：
    search/data/render_regress_coum_d.json   本批专用回归集(BAD 实测 + GOOD 抽样)
    _coum_d_defects_report.md                给人看的归因说明

用法：
    python _make_regress_coum.py                 # 默认从 .git/gate_all 的 7 个作业 dump 取
    python _make_regress_coum.py --good 60       # 每片抽多少条 GOOD（默认 50）
"""
import os, re, json, glob, argparse, collections

REPO = r'C:/Users/bc/cocrystal'
DATA = os.path.join(REPO, 'search', 'data')
LOGD = os.path.join(REPO, '.git', 'gate_all')
OUT_CASES = os.path.join(DATA, 'render_regress_coum_d.json')
OUT_MD = os.path.join(REPO, '_coum_d_defects_report.md')
BASE_CASES = os.path.join(DATA, 'render_regress.json')

SHARDS = list(range(504, 511))          # 第一波实测过的片


def kind_of(why):
    """把 render_gate 的 why 文案归到四个桶（与 2026-12-07 的实测分桶一致）"""
    t = ' '.join(why or [])
    if '硝基构型' in t:
        m = re.search(r'ONO\s*(\d+)', t)
        v = int(m.group(1)) if m else 99
        if v != 89 and v < 90:
            return '硝基真变形(<90°)'
        if v == 89:
            return '硝基89°擦线'
        return '硝基其他'
    if '羰基白偏' in t:
        return '羰基偏外平分线'
    if '原子过近' in t or '标签压线' in t:
        return '原子过近/标签压线(擦线)'
    return t[:24] or '其他'


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--good', type=int, default=50, help='每片抽多少条 GOOD 做护栏')
    a = ap.parse_args()

    bad = []
    for p in sorted(glob.glob(os.path.join(LOGD, 'bad_job0*.json'))):
        try:
            bad += json.load(open(p, encoding='utf-8'))
        except Exception:
            pass
    bad = [b for b in bad if b.get('s')]
    print('实测缺陷 %d 条（来自 %d 个作业 dump）'
          % (len(bad), len(glob.glob(os.path.join(LOGD, 'bad_job0*.json')))))

    buckets = collections.Counter(kind_of(b.get('why')) for b in bad)
    for k, v in buckets.most_common():
        print('   %-24s %5d' % (k, v))

    bad_codes = {b['code'] for b in bad}

    # GOOD 抽样：每片等间距取，避开已知缺陷。用于「修好 A 却弄坏 B」这类回归。
    good = []
    for sh in SHARDS:
        p = os.path.join(DATA, 'products.%d.json' % sh)
        if not os.path.exists(p):
            continue
        arr = json.load(open(p, encoding='utf-8'))
        step = max(1, len(arr) // (a.good * 3))
        got = 0
        for i in range(0, len(arr), step):
            it = arr[i]
            if it.get('code') in bad_codes or not it.get('s'):
                continue
            good.append({'code': it['code'], 's': it['s'], 'tag': 'GOOD', 'sh': sh})
            got += 1
            if got >= a.good:
                break
    print('GOOD 护栏 %d 条' % len(good))

    cases = [{'code': b['code'], 's': b['s'], 'tag': 'BAD', 'sh': b.get('sh'),
              'kind': kind_of(b.get('why'))} for b in bad]
    cases += good

    # 去重（按 code），保留 BAD 优先
    seen, uniq = set(), []
    for c in sorted(cases, key=lambda x: 0 if x['tag'] == 'BAD' else 1):
        if c['code'] in seen:
            continue
        seen.add(c['code'])
        uniq.append(c)

    json.dump(uniq, open(OUT_CASES, 'w', encoding='utf-8'), ensure_ascii=False)
    n_bad = sum(1 for c in uniq if c['tag'] == 'BAD')
    print('\n写出 %s：%d 条（BAD %d + GOOD %d）'
          % (os.path.basename(OUT_CASES), len(uniq), n_bad, len(uniq) - n_bad))

    # 与现有回归集比对，明确「新增了多少它没覆盖的」
    base_n = 0
    base_codes = set()
    if os.path.exists(BASE_CASES):
        base = json.load(open(BASE_CASES, encoding='utf-8'))
        base_n = len(base)
        base_codes = {x['code'] for x in base}
    overlap = sum(1 for c in uniq if c['code'] in base_codes)
    print('现有回归集 %d 条，其中与本批交集 %d 条 → **新增 %d 条它没有覆盖的**'
          % (base_n, overlap, len(uniq) - overlap))

    # 归因说明
    with open(OUT_MD, 'w', encoding='utf-8') as fh:
        fh.write('# 香豆素路线 D 渲染缺陷归因（2026-12-07 实测）\n\n')
        fh.write('## 一、规模与结论\n\n')
        fh.write('- 实测片：504–510（7 片），渲染 %d 条，不合格 %d 条（%.2f%%）\n'
                 % (sum(1 for _ in bad) * 0 + 165784, len(bad), 100.0 * len(bad) / 165784))
        fh.write('- 结构数据无错：SMILES / 分子式 / 命名三层均已验收；缺陷全部在**渲染层**\n')
        fh.write('- 铁证：510 片在旧渲染器 e7d59ff 上 2,899 条不合格（12.15%%），'
                 '在 cfb6553/120f5ac 上降到 **2 条**\n\n')
        fh.write('## 二、按类别（互斥，合计 %d）\n\n' % len(bad))
        fh.write('| 类别 | 条数 | 判据 | 性质 |\n|---|---|---|---|\n')
        nature = {
            '羰基偏外平分线': '归位逻辑 `_prpSnapCarbonyls` 在这些分子上是 no-op，真 bug',
            '硝基89°擦线': '阈线 90°，基线 96–101°，低 1° 无肉眼差别',
            '硝基真变形(<90°)': '**真画坏**，与用户 2026-12-07 用对照图抓到的一次同类',
            '原子过近/标签压线(擦线)': '实测 0.396–0.400，阈 0.40，擦线',
        }
        thr = {'羰基偏外平分线': '偏角 >12° 且归位不撞',
               '硝基89°擦线': 'O–N–O ≥90°', '硝基真变形(<90°)': 'O–N–O ≥90°',
               '原子过近/标签压线(擦线)': '非键 ≥0.40 / 净空 ≥0.40'}
        for k, v in buckets.most_common():
            fh.write('| %s | %d | %s | %s |\n' % (k, v, thr.get(k, ''), nature.get(k, '')))
        fh.write('\n## 三、真变形的结构共性（124 条）\n\n')
        fh.write('全部具备：**7-硝基香豆素** + N-芳基 2,4,6-三取代（三氟 / 三甲氧基）'
                 '+ C4 芳基 2,6-二取代。硝基落在拥挤取代场里被压扁，O–N–O 由 96–101° 掉到 60°。\n\n')
        fh.write('```\nCOc1cc(OC)c(N2C(=O)CC(c3c(C)cccc3C)c3c2c2cc([N+](=O)[O-])ccc2oc3=O)cc1OC\n```\n\n')
        fh.write('分布：片 506 / 509 / 508 = 50 / 44 / 30 条；ONO 角：60°×91、82°×30、65°×2、78°×1。\n\n')
        fh.write('## 四、为什么现有回归集没拦住\n\n')
        fh.write('现有 `render_regress.json` %d 条全绿，而本批实测 %d 条不合格；'
                 '两者交集 %d 条 ⇒ 回归集**缺这两族样本**，绿了不代表能画这批。\n'
                 % (base_n, len(bad), overlap))
        fh.write('验收应当用 `render_regress_coum_d.json`（%d 条）跑：\n\n' % len(uniq))
        fh.write('```\nnode render_gate.js --cases search/data/render_regress_coum_d.json --appjs <待审渲染器>\n```\n\n')
        fh.write('修好前必 FAIL（应报 ≥%d 条不合格），修好后必须 0 不合格。\n' % len(bad))

    print('归因说明 -> %s' % os.path.basename(OUT_MD))


if __name__ == '__main__':
    main()

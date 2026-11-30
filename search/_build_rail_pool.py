#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""构建首页两侧滚动「代表池」：293 个类别各取 1 条代表结构。

规则（2026-11-30 用户确认：重点类人工锚点 + 其余启发式）：
  1. 硬锚点：现有 rails.js 的 17 条（16 个类别）是用户已确认的展示结构，原样保留；
  2. 记忆中的文献锚点 InChIKey 已逐一验证 —— 11 个全部未命中本库
     （那些是母体/类比物，库里只有取代衍生物），故不再作为硬锚点使用；
  3. 其余类别按「基础原料 + 分子量适中 + 结构简洁 + 常见取代基」打分取 Top1，
     打分细节见 _score()。每条记录 sel 字段标明 anchor / heuristic。

批次：按类别规模降序 round-robin 分配到 BATCHES 批（每批 <= BATCH_SIZE 条），
保证每天都有头部大类打头，15 天一轮不重复。

用法： python search/_build_rail_pool.py
输出： search/data/rail_pool.json
"""
import collections
import glob
import json
import os
import re

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, 'data')
BATCH_SIZE = 20

# 现有 17 条已确认展示结构（code 为硬锚点）
ANCHOR_CODES = {
    'CC-2I8zxxJmA', 'CC-ELLk2CRoi', 'CC-bEuBVoQFS', 'CC-mRx17fOXH',
    'CC-HR8BrrnY5', 'CC-GF1TLL42I', 'CC-HuU2g06cT', 'CC-xCLkKIDFE',
    'CC-5L1lFnBNp', 'CC-PeAShlkmM', 'CC-jOcQwjcgS', 'CC-idON5eLdw',
    'CC-K5vges6do', 'CC-eO0xzj59y', 'CC-Gl89JtM9d', 'CC-ZT0vI618p',
    'CC-PZUvJ1pZo',
}

CAS_RE = re.compile(r'CAS\s*(\d{2,7}-\d{2}-\d)')
COMMON = ('甲基', '甲氧基', '苯基', '乙酯', '甲酯', '氟', '氯', '乙酰', '硝基')
BULKY = ('三氟甲基', '叔丁', '苄基', '萘基', '金刚烷', '碘', '溴')


def _clean_name(name):
    """展示层清洗：去掉历史名字尾巴的［酸酐：…］/［醛：…］等原料夹带。"""
    return re.sub(r'［[^］]*］\s*$', '', name or '').strip()


def _score(it):
    """越大越「基础/常见/实用」。纯启发式，不冒充文献依据。"""
    mw = float(it.get('m') or 0)
    name = it.get('n') or ''
    smi = it.get('s') or ''
    raw = it.get('a') or ''
    x = it.get('x') or {}
    parts = [p.strip() for p in raw.split(';') if p.strip()]

    s = 0.0
    # 1) 分子量：330 附近最佳，偏离 20 扣 1，最多扣 18
    s += 20 - min(18.0, abs(mw - 330) / 20.0)
    # 2) 原料基础性：名字越短越基础；CAS 非空说明原料可查可得
    s += max(0.0, 16 - sum(min(len(p), 70) / 7.0 for p in parts))
    s += 4.0 * sum(1 for p in parts if CAS_RE.search(p))
    # 3) 常见取代基命中；大位阻/重卤素扣分
    s += 1.5 * sum(1 for w in COMMON if w in name)
    s -= 5.0 * sum(1 for w in BULKY if w in name)
    # 4) 结构简洁：环数 2~4 最佳；离子/盐、过多卤素扣分
    arom = x.get('arom_rings') if isinstance(x, dict) else None
    if isinstance(arom, int):
        s += 4.0 if 1 <= arom <= 3 else -2.0
    if re.search(r'\[[^\]]*[+-]\]', smi):
        s -= 12.0
    if smi.count('Br') + smi.count('I') >= 2:
        s -= 6.0
    # 5) 确定性 tie-break（code 字典序靠前者优先）
    return round(s, 4), it.get('code', '')


def main():
    stats = json.load(open(os.path.join(DATA, 'stats.json'), encoding='utf-8'))
    sizes = stats['by_category']
    order = sorted(sizes, key=lambda k: (-sizes[k], k))
    rank = {k: i for i, k in enumerate(order)}

    best = {}
    anchored = set()
    n_records = 0
    for f in sorted(glob.glob(os.path.join(DATA, 'products.*.json'))):
        for it in json.load(open(f, encoding='utf-8')):
            if not isinstance(it, dict):
                continue
            n_records += 1
            code = it.get('code')
            g = it.get('g')
            if not code or not g:
                continue
            if code in ANCHOR_CODES:
                anchored.add(code)
                cur = (1e9, '')  # 硬锚点权重压倒一切
                sel = 'anchor'
            else:
                cur, sel = _score(it), 'heuristic'
            if g not in best or cur > best[g][0]:
                best[g] = (cur, it, sel)

    missing = ANCHOR_CODES - anchored
    if missing:
        raise SystemExit('硬锚点未在库中找到: ' + ', '.join(sorted(missing)))

    # round-robin 分批：按规模降序轮转，保证每批都有头部大类
    n_batch = -(-len(order) // BATCH_SIZE)
    buckets = [[] for _ in range(n_batch)]
    for i, cat in enumerate(order):
        sc, it, sel = best[cat]
        buckets[i % n_batch].append({
            'cat': cat,
            'name': _clean_name(it.get('n', '')),
            'code': it['code'],
            's': it.get('s', ''),
            'f': it.get('f', ''),
            'm': it.get('m'),
            'a': it.get('a', ''),
            'r': it.get('r', ''),
            'sel': sel,
            'score': sc[0] if sel == 'heuristic' else None,
            'size': sizes[cat],
            'rank': rank[cat],
        })
    for b in buckets:
        b.sort(key=lambda d: (d['rank'], d['code']))

    pool = {
        'version': 1,
        'generated': '2026-11-30',
        'batch_size': BATCH_SIZE,
        'batches': n_batch,
        'n_categories': len(best),
        'n_records_scanned': n_records,
        'n_anchors': len(anchored),
        'rules': '硬锚点=现有17条; 其余=基础原料(含CAS)+MW近330+环数1-3+常见取代基-位阻/离子/重卤素; 按类规模降序round-robin分批',
        'items': [it for b in buckets for it in b],
    }
    out = os.path.join(DATA, 'rail_pool.json')
    with open(out, 'w', encoding='utf-8') as fh:
        json.dump(pool, fh, ensure_ascii=False, indent=1)
    print('扫描 %d 条, 类别 %d, 批数 %d, 硬锚点 %d/%d' %
          (n_records, len(best), n_batch, len(anchored), len(ANCHOR_CODES)))
    for i, b in enumerate(buckets):
        print('批 %02d  n=%2d  %s' % (i + 1, len(b),
              ' | '.join(d['cat'][:14] for d in b[:4])))
    print('输出', out)


if __name__ == '__main__':
    main()

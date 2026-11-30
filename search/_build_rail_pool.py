#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""构建首页两侧滚动「代表池」：产物类别各 1 条代表 + 随机补齐到 300 条。

规则（2026-11-30 用户两次确认）：
  1. **原料库零参与**（k != 'product' 一律跳过）：4 个纯原料类别
     （有机肼/芳香单胺/酰肼/苯并噻唑-2-胺）整类剔除，初版曾误收 4 条原料。
  2. 硬锚点：现有 rails.js 的 17 条已确认展示结构（覆盖 15 个产物类别）。
  3. 记忆中的文献锚点 IK 11 个全部未命中本库（母体/类比物 vs 取代衍生物），不用。
  4. 其余产物类别按「基础原料 + 分子量适中 + 结构简洁 + 常见取代基」打分取 Top1。
  5. 随机补齐：从产物库按固定种子 md5(code) 排序抽 N 条，每类最多再补 1 条，
     sel='random'。用户要求「随机补充，共 300 条」。

批次：固定 15 批 × 20 条。按类别规模降序 round-robin 分配，每批都有头部大类打头。

用法： python search/_build_rail_pool.py
输出： search/data/rail_pool.json
"""
import glob
import hashlib
import heapq
import json
import os
import re

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, 'data')
BATCH_SIZE = 20
TARGET = 300
SEED = '20261130-rail-pool'
CAND_HEAP = 4000          # 随机候选池大小（足够覆盖每类补 1 条）

# 现有 17 条已确认展示结构（code 为硬锚点，全部为 product）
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
    s += 20 - min(18.0, abs(mw - 330) / 20.0)
    s += max(0.0, 16 - sum(min(len(p), 70) / 7.0 for p in parts))
    s += 4.0 * sum(1 for p in parts if CAS_RE.search(p))
    s += 1.5 * sum(1 for w in COMMON if w in name)
    s -= 5.0 * sum(1 for w in BULKY if w in name)
    arom = x.get('arom_rings') if isinstance(x, dict) else None
    if isinstance(arom, int):
        s += 4.0 if 1 <= arom <= 3 else -2.0
    if re.search(r'\[[^\]]*[+-]\]', smi):
        s -= 12.0
    if smi.count('Br') + smi.count('I') >= 2:
        s -= 6.0
    return round(s, 4), it.get('code', '')


def _rndkey(code):
    """固定种子的确定性随机键，保证可复现。"""
    return hashlib.md5((SEED + '|' + code).encode('utf-8')).hexdigest()


def main():
    stats = json.load(open(os.path.join(DATA, 'stats.json'), encoding='utf-8'))
    sizes = stats['by_category']

    best = {}                       # cat -> (score, record, sel)
    anchored = set()
    cand_heap = []                  # (rndkey, code, cat)
    cand_rec = {}                   # code -> record   (仅候选池, 控内存)
    n_product = 0
    n_reagent = 0

    # 只扫真分片（排除 products.manifest.json）
    for f in sorted(glob.glob(os.path.join(DATA, 'products.[0-9]*.json'))):
        for it in json.load(open(f, encoding='utf-8')):
            if not isinstance(it, dict):
                continue
            # ★ 原料库零参与
            if it.get('k') != 'product':
                n_reagent += 1
                continue
            n_product += 1
            code, g = it.get('code'), it.get('g')
            if not code or not g:
                continue

            if code in ANCHOR_CODES:
                anchored.add(code)
                cur, sel = (1e9, ''), 'anchor'
            else:
                cur, sel = _score(it), 'heuristic'
            if g not in best or cur > best[g][0]:
                best[g] = (cur, it, sel)

            key = _rndkey(code)
            if len(cand_heap) < CAND_HEAP:
                heapq.heappush(cand_heap, (key, code, g))
                cand_rec[code] = it
            elif key < cand_heap[0][0]:
                old = heapq.heapreplace(cand_heap, (key, code, g))[1]
                cand_rec.pop(old, None)
                cand_rec[code] = it

    missing = ANCHOR_CODES - anchored
    if missing:
        raise SystemExit('硬锚点未在产物库中找到: ' + ', '.join(sorted(missing)))

    # 随机补齐到 TARGET：每类最多再补 1 条，优先类别分散
    chosen = {it[1]['code'] for it in best.values()}
    ranks = {k: i for i, k in enumerate(sorted(best, key=lambda k: (-sizes[k], k)))}
    extra, extra_cats, extra_codes = [], set(), set()
    for _, code, g in sorted(cand_heap):
        if len(best) + len(extra) >= TARGET:
            break
        if code in chosen or code in extra_codes or g in extra_cats:
            continue
        extra.append((code, g, cand_rec[code], 'random'))
        extra_cats.add(g)
        extra_codes.add(code)
    # 兜底：若按类分散不足，放宽同类限制（仍严格 code 去重）
    for _, code, g in sorted(cand_heap):
        if len(best) + len(extra) >= TARGET:
            break
        if code in chosen or code in extra_codes:
            continue
        extra.append((code, g, cand_rec[code], 'random'))
        extra_codes.add(code)

    all_items = [(it[1]['code'], g, it[1], it[2]) for g, it in best.items()] + extra
    if len(all_items) != TARGET:
        raise SystemExit('补齐失败: 期望 %d, 实 %d' % (TARGET, len(all_items)))

    # 固定 15 批 round-robin；按 scale 降序, 补充条目跟本类排在一起
    all_items.sort(key=lambda t: (ranks.get(t[1], 9999), t[0]))
    n_batch = TARGET // BATCH_SIZE
    buckets = [[] for _ in range(n_batch)]
    for i, (code, g, it, sel) in enumerate(all_items):
        sc = _score(it)[0] if sel == 'heuristic' else None
        buckets[i % n_batch].append({
            'cat': g,
            'name': _clean_name(it.get('n', '')),
            'code': code,
            's': it.get('s', ''),
            'f': it.get('f', ''),
            'm': it.get('m'),
            'a': it.get('a', ''),
            'r': it.get('r', ''),
            'sel': sel,
            'score': sc,
            'size': sizes.get(g, 0),
            'rank': ranks.get(g, 9999),
        })

    pool = {
        'version': 2,
        'generated': '2026-11-30',
        'batch_size': BATCH_SIZE,
        'batches': n_batch,
        'n_categories': len(best),
        'n_records_scanned': n_product,
        'n_reagent_skipped': n_reagent,
        'n_anchors': len(anchored),
        'n_random': len(extra),
        'seed': SEED,
        'rules': ('原料库零参与(k=product only); 硬锚点=已确认17条; '
                  '其余按基础原料(含CAS)+MW近330+环数1-3+常见取代基-位阻/离子/重卤素; '
                  'md5(seed|code)确定性随机补齐到300; 按类规模降序round-robin分15批'),
        'items': [it for b in buckets for it in b],
    }
    out = os.path.join(DATA, 'rail_pool.json')
    with open(out, 'w', encoding='utf-8') as fh:
        json.dump(pool, fh, ensure_ascii=False, indent=1)
    print('产物 %d 条, 原料跳过 %d 条, 产物类别 %d, 代表 %d + 随机 %d = %d, 批数 %d'
          % (n_product, n_reagent, len(best), len(best), len(extra), len(all_items), n_batch))
    print('随机补充: ' + ', '.join(c for c, _, _, _ in extra))
    print('输出', out)


if __name__ == '__main__':
    main()

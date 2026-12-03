# -*- coding: utf-8 -*-
"""用结构识别结果重建吲唑库名字（107 吲唑-1 / 108 吲唑-2）。

名字 = [{位次}-{取代基}]*-1-{1位基}-1H-吲唑
环上取代基全部来自结构识别，不再信任旧名字里的位次；
1-位部分沿用旧名（只补括号），因为 1-位来自肼原料、与醛无关。
"""
import json, re, sys, collections
from rdkit import Chem, RDLogger
import core_sub as CS
RDLogger.DisableLog('rdApp.*')

SUF = '-1H-吲唑'


def split_name(n):
    """拆出 (环上前缀, 1位部分)"""
    if not n.endswith(SUF):
        return None, None
    body = n[:-len(SUF)]
    depth = 0
    cut = None
    i = 0
    while i < len(body):
        ch = body[i]
        if ch in '([':
            depth += 1
        elif ch in ')]':
            depth -= 1
        elif depth == 0 and body.startswith('-1-', i):
            cut = i
            break
        i += 1
    if cut is None:
        if body.startswith('1-'):
            return '', body[2:]
        return None, None
    return body[:cut], body[cut + 3:]


def fix_y(y):
    """1-位多取代基拼装要加括号"""
    if y and y[0] not in '([（［' and re.search(r'[0-9]-(?!基)', y):
        return '(' + y + ')'
    return y


def main(write=False):
    stat = {}
    samples = []
    for fn in ('products.107.json', 'products.108.json'):
        rows = json.load(open('search/data/' + fn, encoding='utf-8'))
        changed = 0
        skip = 0
        for r in rows:
            m = Chem.MolFromSmiles(r['s'])
            got, unknown = CS.identify(m) if m else (None, ['bad mol'])
            if got is None:
                skip += 1
                continue
            pre, y = split_name(r['n'])
            y = fix_y(y) if y else ''
            if y is None:
                skip += 1
                continue
            head = '-'.join('%d-%s' % (p, got[p]) for p in sorted(got))
            new = (head + '-1-' + y if head else '1-' + y) + SUF
            if new != r['n']:
                if len(samples) < 10:
                    samples.append((r['n'], new))
                r['n'] = new
                changed += 1
        stat[fn] = (len(rows), changed, skip)
        if write:
            json.dump(rows, open('search/data/' + fn, 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
    for fn, (n, c, s) in stat.items():
        print('%s: %d 条 | 改名 %d | 跳过 %d' % (fn, n, c, s))
    for o, n in samples:
        print('  旧:', o)
        print('  新:', n)
    seen = collections.defaultdict(set)
    for fn in ('products.107.json', 'products.108.json'):
        for r in json.load(open('search/data/' + fn, encoding='utf-8')):
            seen[r['n']].add(r['s'])
    dup = {k: v for k, v in seen.items() if len(v) > 1}
    print('同名异构: %d 名 / %d 条' % (len(dup), sum(len(v) for v in dup.values())))
    for k in list(dup)[:5]:
        print('   ', k, len(dup[k]))


if __name__ == '__main__':
    main('--write' in sys.argv)

# -*- coding: utf-8 -*-
"""修吲唑库 4-位取代基：命名引擎把任意 2-取代苯甲醛的 4-位都写成了「苯基」。

映射：苯甲醛 2/3/4/5 位 → 吲唑 4/5/6/7 位（位次 +2），6 位不出现。
名字的 1-位部分保持原样，只重建 4-位。
"""
import json, re, sys, os

DATA = 'search/data/'
SUF = '-1H-吲唑'
SUF_EN = '-1H-indazole'


def split_pos(s):
    """在括号深度 0 处找最后一个 '-1-'，返回 (4位前缀, 1位部分)"""
    depth = 0
    best = None
    i = 0
    while i < len(s):
        ch = s[i]
        if ch in '([':
            depth += 1
        elif ch in ')]':
            depth -= 1
        elif depth == 0 and s.startswith('-1-', i):
            best = i
        i += 1
    if best is None:
        # 名字以 1- 开头（无 4-位取代）："1-Y"
        if s.startswith('1-'):
            return '', s[2:]
        return None, None
    return s[:best], s[best + 3:]


def shift_x(x):
    """把顶层位次 +2（跳过括号内）"""
    out = []
    depth = 0
    i = 0
    while i < len(x):
        ch = x[i]
        if ch in '([':
            depth += 1
            out.append(ch)
        elif ch in ')]':
            depth -= 1
            out.append(ch)
        elif depth == 0 and ch.isdigit():
            j = i
            while j < len(x) and x[j].isdigit():
                j += 1
            out.append(str(int(x[i:j]) + 2))
            i = j
            continue
        else:
            out.append(ch)
        i += 1
    return ''.join(out)


def ald_sub(ald):
    """醛名 → (4位取代基中文, 4位取代基英文)"""
    a = ald.strip()
    if a == '苯甲醛':
        return '', ''
    m = re.match(r'^2-(.+?)苯甲醛$', a)
    if not m:
        return None, None
    x = m.group(1).rstrip('-')
    return shift_x(x), None


def main(write=False):
    stat = {}
    for fn in ('products.107.json', 'products.108.json'):
        rows = json.load(open(DATA + fn, encoding='utf-8'))
        changed = 0
        nosub = 0
        bad = []
        for r in rows:
            seg = [x.strip() for x in r.get('a', '').split('+')]
            ald = re.sub(r'\s*\(CAS[^)]*\)', '', seg[0]).strip() if seg else ''
            x, _ = ald_sub(ald)
            if x is None:
                bad.append((r['n'], ald))
                continue
            n = r['n']
            if not n.endswith(SUF):
                bad.append((n, '后缀不符'))
                continue
            body = n[:-len(SUF)]
            pre, y = split_pos(body)
            if y is None:
                bad.append((n, '找不到 -1-'))
                continue
            # 最小修复：只动 4 位，1 位原样保留
            xf = ('(' + x + ')') if re.search(r'[0-9]', x) else x
            if x == '':
                new = '1-' + y + SUF
            elif x == '苯基':
                new = n
            else:
                new = '4-' + xf + '-1-' + y + SUF
            if new != n:
                r['n'] = new
                changed += 1
            if not x:
                nosub += 1
        stat[fn] = (len(rows), changed, len(bad))
        if bad:
            for b in bad[:5]:
                print('   BAD', fn, b)
        if write:
            json.dump(rows, open(DATA + fn, 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
    for fn, (n, c, b) in stat.items():
        print('%s: %d 条 | 改名 %d | 解析失败 %d' % (fn, n, c, b))
    # 同名异构复查
    import collections
    seen = collections.defaultdict(set)
    for fn in ('products.107.json', 'products.108.json'):
        for r in json.load(open(DATA + fn, encoding='utf-8')):
            seen[r['n']].add(r['s'])
    dup = {k: v for k, v in seen.items() if len(v) > 1}
    print('改名后同名异构: %d 个名 / %d 条' % (len(dup), sum(len(v) for v in dup.values())))
    for k in list(dup)[:5]:
        print('   ', k, len(dup[k]))


if __name__ == '__main__':
    main('--write' in sys.argv)

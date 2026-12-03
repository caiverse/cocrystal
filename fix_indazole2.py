# -*- coding: utf-8 -*-
"""修吲唑库环上取代基被截断：命名引擎只留骨架名，丢了末端官能团
（3-羟甲基苯甲醛 → 写成 5-甲基；4-(2-氨基乙基)苯甲醛 → 写成 6-乙基）。

做法：把醛名的取代基按「苯甲醛位次 +2」映射到吲唑 4~7 位，逐位覆盖名字里的取代基名。
只在位次能对上、且两者不同的时候替换；解析不确定的一律不动。
"""
import json, re, sys, collections

DATA = 'search/data/'
SUF = '-1H-吲唑'

TOK = re.compile(r'([0-9]+)-(\[[^\]]*\]|\([^)]*\)|[^\u0000-\u007f0-9-]+)')


def parse_subs(name):
    """从醛名里取 [(位次int, 取代基str)]，跳过苯甲醛母体"""
    body = name.replace('苯甲醛', '')
    out = []
    for m in TOK.finditer(body):
        try:
            out.append((int(m.group(1)), m.group(2)))
        except ValueError:
            pass
    return out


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


def split_subs(prefix):
    """把环上前缀拆成 [(位次int, 取代基str)]"""
    return parse_subs(prefix)


def rebuild(prefix, want):
    """用醛给出的完整取代基集合重写环上前缀（不与旧前缀合并——旧前缀本身位次就错）"""
    if not want:
        return ''
    return '-'.join('%d-%s' % (k, v) for k, v in sorted(want.items()))


def main(write=False, limit=None):
    rep = collections.Counter()
    samples = []
    for fn in ('products.107.json', 'products.108.json'):
        rows = json.load(open(DATA + fn, encoding='utf-8'))
        ch = 0
        for r in rows:
            seg = [x.strip() for x in r.get('a', '').split('+')]
            ald = re.sub(r'\s*\(CAS[^)]*\)', '', seg[0]).strip() if seg else ''
            subs = parse_subs(ald)
            if not subs and ald == '6-溴异香草醛':
                subs = [(2, '溴'), (5, '羟基'), (4, '甲氧基')]
            if not subs:
                rep['醛无取代基'] += 1
                continue
            want = {}
            ok = True
            for pos, s in subs:
                if not (2 <= pos <= 5):
                    ok = False
                    break
                want[pos + 2] = s
            if not ok:
                rep['位次越界'] += 1
                continue
            pre, y = split_name(r['n'])
            if y is None:
                rep['名字结构异常'] += 1
                continue
            # 1-位若是「多取代基拼装」而非单一母体基，必须加括号（用户规则）
            if re.search(r'[0-9]-(?!基)', y) and not y.startswith('('):
                y = '(' + y + ')'
            newpre = rebuild(pre, want)
            new = (newpre + '-1-' + y if newpre else '1-' + y) + SUF
            if new != r['n']:
                if len(samples) < 12:
                    samples.append((r['n'], new, ald))
                r['n'] = new
                ch += 1
        rep[fn] = ch
        if write:
            json.dump(rows, open(DATA + fn, 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
    print(dict(rep))
    for o, n, a in samples:
        print('  醛:', a)
        print('    旧:', o)
        print('    新:', n)
    # 复查
    seen = collections.defaultdict(set)
    for fn in ('products.107.json', 'products.108.json'):
        for r in json.load(open(DATA + fn, encoding='utf-8')):
            seen[r['n']].add(r['s'])
    dup = {k: v for k, v in seen.items() if len(v) > 1}
    print('改名后同名异构: %d 名 / %d 条' % (len(dup), sum(len(v) for v in dup.values())))
    for k in list(dup)[:5]:
        print('   ', k, len(dup[k]))


if __name__ == '__main__':
    main('--write' in sys.argv)

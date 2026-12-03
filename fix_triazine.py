# -*- coding: utf-8 -*-
"""修 products.399（三嗪-醛亚胺库）：

结构事实：三嗪环碳上接的是环外亚胺氮（环 C–N=CH–Ar），旧名把这一整块写成
「(Ar亚甲基)」直接连在环碳上，化学上不成立 —— 必须写成「(Ar亚甲基氨基)」。

同时修：
· 12 类坏 X（把醛自身的醛基/酯/磺酸当成芳基名），酸与阴离子分开命名；
· 杂环/稠环位次前缀错位（1-萘亚甲基 → 萘-1-亚甲基）；
· 英文 carbylidene 非规范 → (X-yl)methylideneamino；
· 英文酯/腈倒装形态（methyl X-ylidenebenzoate 等）。
"""
import json
import os
import re
import sys
import collections

D = 'search/data/'
FN = 'products.399.json'
SUF_CN = '-1,3,5-三嗪'
SUF_EN = '-1,3,5-triazine'

BAD = [
    ('(4-醛基苯磺酸亚甲基)', '(4-磺基苯亚甲基氨基)',
     '(4-ylidenebenzenesulfonic acid)', '(4-sulfobenzylideneamino)'),
    ('(4-醛基苯磺酸亚甲基)', '(4-磺酸根苯亚甲基氨基)',
     '(sodium 4-ylidenebenzenesulfonate)', '(4-sulfonatobenzylideneamino)'),
    ('(4-乙酸乙酯亚甲基)', '[4-(2-乙氧基-2-氧代乙基)苯亚甲基氨基]',
     '(ethyl 2-(4-ylidenephenyl)acetate)', '[4-(2-ethoxy-2-oxoethyl)benzylideneamino]'),
    ('(4-苯甲酸乙酯亚甲基)', '(4-乙氧羰基苯亚甲基氨基)',
     '(ethyl 4-ylidenebenzoate)', '(4-ethoxycarbonylbenzylideneamino)'),
    ('(苯甲酸叔丁酯亚甲基)', '(4-叔丁氧羰基苯亚甲基氨基)',
     '(tert-butyl 4-ylidenebenzoate)', '(4-tert-butoxycarbonylbenzylideneamino)'),
    ('(2,4-二醛基苯磺酸亚甲基)', '(2,5-二磺基苯亚甲基氨基)',
     '(2-ylidenebenzene-1,4-disulfonic acid)', '(2,5-disulfobenzylideneamino)'),
    ('(3-醛基邻苯二磺酸亚甲基)', '(2,3-二磺基苯亚甲基氨基)',
     '(3-ylidenebenzene-1,2-disulfonic acid)', '(2,3-disulfobenzylideneamino)'),
    ('(5-醛基-2-氯苯磺酸亚甲基)', '(2-磺基-4-氯苯亚甲基氨基)',
     '(5-chloro-2-ylidenebenzenesulfonic acid)', '(4-chloro-2-sulfobenzylideneamino)'),
    ('(5-醛基-2-甲基苯磺酸亚甲基)', '(3-磺基-4-甲基苯亚甲基氨基)',
     '(5-ylidene-2-methylbenzenesulfonic acid)', '(4-methyl-3-sulfobenzylideneamino)'),
    ('(5-醛基-2-甲氧基苯磺酸亚甲基)', '(3-磺基-4-甲氧基苯亚甲基氨基)',
     '(5-ylidene-2-methoxybenzenesulfonic acid)', '(4-methoxy-3-sulfobenzylideneamino)'),
    ('(5-醛基-2-羟基苯磺酸亚甲基)', '(3-磺基-4-羟基苯亚甲基氨基)',
     '(5-ylidene-2-hydroxybenzenesulfonic acid)', '(4-hydroxy-3-sulfobenzylideneamino)'),
    ('(5-醛基呋喃-2-磺酸亚甲基)', '[(5-磺基呋喃-2-基)亚甲基氨基]',
     '(5-ylidenefuran-2-sulfonic acid)', '[(5-sulfofuran-2-yl)methylideneamino]'),
]

# 英文里芳基被写成酯/腈倒装：中文已对，只改英文
EN_INV = [
    (r'^(\d+)-ylidenebenzonitrile$', r'(\g<1>-cyanophenyl)methylidene'),
    (r'^methyl (\d+)-ylidenebenzoate$', r'(\g<1>-(methoxycarbonyl)phenyl)methylidene'),
    (r'^\((\d+)-ylidenephenyl\) acetate$', r'(\g<1>-acetoxyphenyl)methylidene'),
]

# 中文位次前缀错位（1-萘亚甲基 → 萘-1-亚甲基）：位标要跟在母体后
CN_LOC = re.compile(r'(\d+)-(萘|蒽|菲|芘|吡啶|喹啉|异喹啉|嘧啶|吡嗪|哒嗪|呋喃|噻吩|吲哚|咪唑|吡唑|噁唑|噻唑)(亚甲基)$')

RING_EN = {
    'thiophene': 'thiophen', 'pyridine': 'pyridin', 'naphthalene': 'naphthalen',
    'anthracene': 'anthracen', 'phenanthrene': 'phenanthren', 'pyrene': 'pyren',
    'quinoline': 'quinolin', 'isoquinoline': 'isoquinolin', 'furan': 'furan',
    'oxazole': 'oxazol', 'thiazole': 'thiazol', 'pyrrole': 'pyrrol', 'indole': 'indol',
    'benzothiophene': 'benzothiophen', 'benzofuran': 'benzofuran',
    'benzodioxole': 'benzodioxol', 'acridine': 'acridin', 'carbazole': 'carbazol',
    'benzoxazole': 'benzoxazol', 'benzothiazole': 'benzothiazol',
    'benzimidazole': 'benzimidazol', 'benzotriazole': 'benzotriazol',
    'benzene': 'phenyl', 'purine': 'purin', 'quinazoline': 'quinazolin',
    'naphthyridine': 'naphthyridin', 'oxadiazole': 'oxadiazol',
    'thiadiazole': 'thiadiazol', 'triazole': 'triazol', 'triazine': 'triazin',
    'benzodioxine': 'benzodioxin', 'fluorene': 'fluoren', 'pyridazine': 'pyridazin',
    'pyrazine': 'pyrazin', 'quinoxaline': 'quinoxalin', 'chromene': 'chromen',
    'dibenzothiophene': 'dibenzothiophen', 'pyrimidine': 'pyrimidin',
    'tetrazole': 'tetrazol', 'isoxazole': 'isoxazol', 'isothiazole': 'isothiazol',
    'thieno': 'thieno', 'azulene': 'azulen',
    'pyrazole': 'pyrazol', 'imidazole': 'imidazol', 'thiophen': 'thiophen',
}


def split_dash(s):
    """按 '-' 切分，但不切括号内的连字符（imidazo[1,2-a]pyridine）"""
    out, cur, dep = [], [], 0
    for ch in s:
        if ch in '([':
            dep += 1
        elif ch in ')]':
            dep -= 1
        if ch == '-' and dep == 0:
            out.append(''.join(cur))
            cur = []
        else:
            cur.append(ch)
    out.append(''.join(cur))
    return out


def split_loc_tokens(s):
    """按 <位标>-<取代基> 切分（位标可含逗号，括号内不切）"""
    toks, cur, dep = [], '', 0
    for i, ch in enumerate(s):
        if ch in '([':
            dep += 1
        elif ch in ')]':
            dep -= 1
        if dep == 0 and i > 0 and ch.isdigit() and s[i - 1] == '-':
            toks.append(cur[:-1])
            cur = ''
        cur += ch
    if cur:
        toks.append(cur)
    return toks


def last_group(s, suf):
    """取紧邻 suf 之前的最后一对配平括号段 → (inner, start) 或 (None, None)"""
    if not s.endswith(suf):
        return None, None
    body = s[:-len(suf)]
    if body[-1:] not in (')', ']'):
        return None, None
    pairs = {')': '(', ']': '['}
    cl = body[-1]
    op = pairs[cl]
    depth = 0
    for i in range(len(body) - 1, -1, -1):
        ch = body[i]
        if ch == cl:
            depth += 1
        elif ch == op:
            depth -= 1
            if depth == 0:
                return body[i + 1:-1], i
    return None, None


def conv_carbylidene(inner):
    """X-carbylidene → (X-yl)methylidene；X 里的取代基可能直接粘在母体前（2-chloropyridine）"""
    body = inner[:-len('carbylidene')].rstrip('-')
    parts = split_dash(body)
    if len(parts) < 2 or not parts[-1].isdigit():
        return None
    loc, tok = parts[-1], parts[-2]
    ring = pre = None
    for name in sorted(RING_EN, key=len, reverse=True):
        if tok.endswith(name):
            ring, pre = name, tok[:-len(name)]
            break
    if ring is None:
        return None
    yl = pre + RING_EN[ring] + '-' + loc + '-yl'
    return '(' + '-'.join(parts[:-2] + [yl]) + ')methylidene'



def match_end(s, i):
    """s[i] 是开括号，返回配对闭括号下标"""
    op = s[i]
    cl = ')' if op == '(' else ']'
    depth = 0
    for j in range(i, len(s)):
        if s[j] == op:
            depth += 1
        elif s[j] == cl:
            depth -= 1
            if depth == 0:
                return j
    return -1


def cn_group(inner, stat):
    """单个取代基段的中文处理；不是亚胺段则原样返回"""
    if not inner.endswith(('亚甲基', '亚甲基氨基')):
        return inner, ('[', ']') if '(' in inner else ('(', ')')
    it = CN_LOC.sub(r'\2-\1-\3', inner)
    while '--' in it:
        it = it.replace('--', '-')
    if it.endswith('亚甲基'):
        it += '氨基'
        stat['cn_amino'] += 1
    m = re.match(r'^(.*)苯亚甲基氨基$', it)
    if m and m.group(1):
        toks = split_loc_tokens(m.group(1))
        if len(toks) > 1 and all(re.match(r'\d', t) for t in toks):
            key = lambda t: (int(re.match(r'(\d+)', t).group(1)), t)
            st = '-'.join(sorted(toks, key=key)) + '苯亚甲基氨基'
            if st != it:
                stat['cn_sort'] += 1
            it = st
    return it, ('[', ']') if '(' in it else ('(', ')')


def en_group(inner, stat):
    if not inner.endswith(('benzylidene', 'methylidene', 'carbylidene', 'amino',
                           'benzonitrile', 'benzoate', 'acetate')):
        return inner, ('[', ']') if '(' in inner else ('(', ')')
    it = inner
    for rx, rep in EN_INV:
        if re.fullmatch(rx, it):
            it = re.sub(rx, rep, it)
            stat['en_inv'] += 1
    if 'carbylidene' in it:
        c = conv_carbylidene(it)
        if c is None:
            return inner, ('[', ']') if '(' in inner else ('(', ')')
        it = c
        stat['carbylidene'] += 1
    if it.endswith(('benzylidene', 'methylidene')):
        it += 'amino'
        stat['en_amino'] += 1
    return it, ('[', ']') if '(' in it else ('(', ')')


def map_groups(name, suf, fn, stat, flag):
    if not name.endswith(suf):
        flag.append(('缺母体后缀', name))
        return name
    body = name[:-len(suf)]
    out, i = [], 0
    while i < len(body):
        ch = body[i]
        if ch in '([':
            j = match_end(body, i)
            if j < 0:
                flag.append(('括号不配平', name))
                return name
            inner, (ob, cb) = fn(body[i + 1:j], stat)
            out.append(ob + inner + cb)
            i = j + 1
        else:
            out.append(ch)
            i += 1
    return ''.join(out) + suf


def fix_en(e, stat, flag):
    return map_groups(e, SUF_EN, en_group, stat, flag)


def fix_cn(n, stat, flag):
    return map_groups(n, SUF_CN, cn_group, stat, flag)


def main(write=False):
    rows = json.load(open(D + FN, encoding='utf-8'))
    stat = collections.Counter()
    flag = []
    for r in rows:
        n, e = r['n'], r['e']
        # 坏 X：英文命中即同时替换中文（酸/阴离子靠英文区分）
        for oc, nc, oe, ne in BAD:
            if oe in e:
                e = e.replace(oe, ne)
                if oc in n:
                    n = n.replace(oc, nc)
                    stat['cn_bad'] += 1
        r['n'] = fix_cn(n, stat, flag)
        r['e'] = fix_en(e, stat, flag)
    print(dict(stat), '| 待处理', len(flag))
    for f in flag[:8]:
        print('   ', f)
    for fld in ('n', 'e'):
        seen = collections.defaultdict(set)
        for r in rows:
            seen[r[fld]].add(r['s'])
        dup = {k: v for k, v in seen.items() if len(v) > 1}
        print('%s 同名异构: %d 名 / %d 条' % (fld, len(dup), sum(len(v) for v in dup.values())))
        for k in list(dup)[:4]:
            print('     ', k, len(dup[k]))
    if write and not flag:
        json.dump(rows, open(D + FN, 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
        size = os.path.getsize(D + FN)
        mani = json.load(open(D + 'products.manifest.json', encoding='utf-8'))
        k = mani['shards'].index(FN)
        old = mani['bytes'][k]
        mani['bytes'][k] = size
        json.dump(mani, open(D + 'products.manifest.json', 'w', encoding='utf-8'),
                  ensure_ascii=False, separators=(',', ':'))
        print('写出 %s %d bytes (原 %d)' % (FN, size, old))
    return flag


if __name__ == '__main__':
    main('--write' in sys.argv)

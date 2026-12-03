# -*- coding: utf-8 -*-
"""分片 13 命名器: 咪唑并[2,1-b][1,3]苯并噻唑衍生物, 结构驱动取名。

位标依据(已双重确认):
  ① 用户确认 5/6/7/8;
  ② CSD EntryId 12342 `7-methoxy-2,3-diphenylimidazo[2,1-b][1,3]benzothiazole`
     的 InChIKey HILVDFPRMXUTQB == 库内 CC-J2fmcLXKs(2-氨基-6-甲氧基苯并噻唑 + 苯偶酰)
     => 苯并噻唑位次映射 btz 4->5, 5->6, 6->7, 7->8; 咪唑两碳为 2/3 位。
  ③ CSD EntryId 405290 `2-phenyl-5,6,7,8-tetrahydroimidazo[2,1-b][1,3]benzothiazole`
     独立印证苯环四个碳就是 5,6,7,8。

只处理非稠合的 256 条; 64 条稠合饱和环(c2/c3 共用另一个环)原样跳过。
"""
import json, re
from rdkit import Chem, RDLogger
RDLogger.DisableLog('rdApp.*')

DATA = 'C:/Users/bc/cocrystal/search/data/products.13.json'
BOND = Chem.BondType.SINGLE
PARENT_CN = '咪唑并[2,1-b][1,3]苯并噻唑'
PARENT_EN = 'imidazo[2,1-b][1,3]benzothiazole'

# 片段规范 SMILES -> (中文, 英文, 是否简单基团可直接加"二/di")
IMID = {
    '*C':              ('甲基', 'methyl', True),
    '*CC':             ('乙基', 'ethyl', True),
    '*CCC':            ('丙基', 'propyl', True),
    '*CCCC':           ('丁基', 'butyl', True),
    '*c1ccccc1':       ('苯基', 'phenyl', True),
    '*c1ccc(C)cc1':    ('4-甲基苯基', '4-methylphenyl', False),
    '*c1cccc(C)c1':    ('3-甲基苯基', '3-methylphenyl', False),
    '*c1ccc(Br)cc1':   ('4-溴苯基', '4-bromophenyl', False),
    '*c1ccccc1Br':     ('2-溴苯基', '2-bromophenyl', False),
    '*c1ccc(O)cc1':    ('4-羟基苯基', '4-hydroxyphenyl', False),
    '*c1ccc(Cl)cc1':   ('4-氯苯基', '4-chlorophenyl', False),
    '*c1ccccc1Cl':     ('2-氯苯基', '2-chlorophenyl', False),
    '*c1ccc(F)cc1':    ('4-氟苯基', '4-fluorophenyl', False),
    '*c1ccc(OC)cc1':   ('4-甲氧基苯基', '4-methoxyphenyl', False),
    '*c1cccc(OC)c1':   ('3-甲氧基苯基', '3-methoxyphenyl', False),
    '*c1ccccc1OC':     ('2-甲氧基苯基', '2-methoxyphenyl', False),
}
BENZ = {
    '*C':                ('甲基', 'methyl', True),
    '*Cl':               ('氯', 'chloro', True),
    '*Br':               ('溴', 'bromo', True),
    '*F':                ('氟', 'fluoro', True),
    '*OC':               ('甲氧基', 'methoxy', True),
    '*OCC':              ('乙氧基', 'ethoxy', True),
    '*C(=O)O':           ('羧基', 'carboxy', True),
    '*C(=O)OCC':         ('乙氧羰基', 'ethoxycarbonyl', True),
    '*[N+](=O)[O-]':     ('硝基', 'nitro', True),
    '*S(C)(=O)=O':       ('甲砜基', 'methylsulfonyl', True),
}


def locate(m):
    ri = m.GetRingInfo()
    rings = [list(r) for r in ri.AtomRings()]
    Ss = [a for a in range(m.GetNumAtoms())
          if m.GetAtomWithIdx(a).GetSymbol() == 'S' and m.GetAtomWithIdx(a).IsInRing()]
    if len(Ss) != 1:
        return None
    S = Ss[0]
    thia = None
    for r in rings:
        if len(r) == 5 and S in r and any(m.GetAtomWithIdx(a).GetSymbol() == 'N' for a in r):
            thia = r; break
    if thia is None:
        return None
    imid = None
    for r in rings:
        if len(r) != 5 or S in r:
            continue
        ns = [a for a in r if m.GetAtomWithIdx(a).GetSymbol() == 'N']
        if len(ns) == 2 and len(set(r) & set(thia)) == 2:
            imid = r; break
    if imid is None:
        return None
    bN = next((a for a in thia if m.GetAtomWithIdx(a).GetSymbol() == 'N'), None)
    if bN is None:
        return None
    benz = None
    for r in rings:
        if len(r) != 6 or not all(m.GetAtomWithIdx(a).GetSymbol() == 'C' for a in r):
            continue
        hasS = any(S in [x.GetIdx() for x in m.GetAtomWithIdx(a).GetNeighbors()] for a in r)
        hasN = any(bN in [x.GetIdx() for x in m.GetAtomWithIdx(a).GetNeighbors()] for a in r)
        if hasS and hasN:
            benz = r; break
    if benz is None:
        return None
    bset = set(benz)
    c8a = next((x.GetIdx() for x in m.GetAtomWithIdx(S).GetNeighbors() if x.GetIdx() in bset), None)
    c4a = next((x.GetIdx() for x in m.GetAtomWithIdx(bN).GetNeighbors() if x.GetIdx() in bset), None)
    if c4a is None or c8a is None:
        return None
    ic = [a for a in imid if m.GetAtomWithIdx(a).GetSymbol() == 'C']
    fusion_c = [a for a in ic if any(x.GetIdx() == S for x in m.GetAtomWithIdx(a).GetNeighbors())]
    cand = [a for a in ic if a not in fusion_c]
    if len(cand) != 2:
        return None
    n1c = [a for a in imid if m.GetAtomWithIdx(a).GetSymbol() == 'N' and a != bN]
    if len(n1c) != 1:
        return None
    n1 = n1c[0]
    c2 = next((a for a in cand if n1 in [x.GetIdx() for x in m.GetAtomWithIdx(a).GetNeighbors()]), None)
    if c2 is None:
        return None
    c3 = [a for a in cand if a != c2][0]
    adj = {a: [x.GetIdx() for x in m.GetAtomWithIdx(a).GetNeighbors() if x.GetIdx() in bset] for a in benz}
    cur, prev, order = c4a, None, []
    for _ in range(6):
        order.append(cur)
        nxt = [x for x in adj[cur] if x != prev]
        if cur == c4a and len(nxt) > 1:
            nxt = [x for x in nxt if x != c8a]
        if not nxt:
            break
        prev, cur = cur, nxt[0]
    if len(order) != 6 or order[0] != c4a or order[5] != c8a:
        return None
    loc = {order[i]: i + 4 for i in range(1, 5)}
    ann = any(c2 in r and c3 in r and set(r) != set(imid) for r in rings)
    return dict(imid=imid, benz=benz, c2=c2, c3=c3, loc=loc, ann=ann)


def frags(m, ring_atoms, idx):
    outs = [x.GetIdx() for x in m.GetAtomWithIdx(idx).GetNeighbors() if x.GetIdx() not in ring_atoms]
    res = []
    for out in outs:
        em = Chem.RWMol(m)
        try:
            Chem.Kekulize(em, clearAromaticFlags=True)
        except Exception:
            pass
        dummy = em.AddAtom(Chem.Atom(0))
        em.AddBond(dummy, out, BOND)
        em.RemoveBond(idx, out)
        try:
            Chem.SanitizeMol(em)
        except Exception:
            res.append('ERR'); continue
        got = None
        for f in Chem.GetMolFrags(em, asMols=True, sanitizeFrags=False):
            if any(a.GetAtomicNum() == 0 for a in f.GetAtoms()):
                got = f; break
        res.append(Chem.MolToSmiles(got) if got is not None else 'ERR')
    return res


def wrap_cn(s):
    if '-' in s or '(' in s or '[' in s:
        return '(' + s + ')' if '(' not in s else '[' + s + ']'
    return s


def wrap_en(s):
    if '-' in s or '(' in s:
        return '(' + s + ')' if '(' not in s else '[' + s + ']'
    return s


def alpha_key(s):
    return re.sub(r'[0-9\-()\[\]]', '', s)


ALK_CN = {1: '甲烷', 2: '乙烷', 3: '丙烷', 4: '丁烷', 5: '戊烷', 6: '己烷'}
ALK_EN = {1: 'methane', 2: 'ethane', 3: 'propane', 4: 'butane', 5: 'pentane', 6: 'hexane'}
NUM_CN = {1: '', 2: '二', 3: '三', 4: '四'}


def bridge_group(m, d):
    """稠合饱和环 -> 二价桥基名。
       只依赖已定案的咪唑 2/3 位, 不依赖四环外围编号(该体系存在无法离线判定的并列取舍)。
       返回 (cn, en) 如 ('丁烷-1,4-二基','butane-1,4-diyl') / ('1,3,3-三甲基丁烷-1,4-二基',...)
    """
    imid, c2, c3 = set(d['imid']), d['c2'], d['c3']
    add = None
    for r in m.GetRingInfo().AtomRings():
        if c2 in r and c3 in r and set(r) != imid:
            add = list(r); break
    if add is None:
        return None, '找不到稠合环'
    s = set(add)
    # 从 c2 沿稠合环(不走 c2-c3 直连)走到 c3 的链
    chain, cur, prev = [], c2, None
    while True:
        nxt = [x.GetIdx() for x in m.GetAtomWithIdx(cur).GetNeighbors()
               if x.GetIdx() in s and x.GetIdx() != prev]
        if cur == c2:
            nxt = [x for x in nxt if x != c3]
        if not nxt:
            return None, '稠合环开链失败'
        prev, cur = cur, nxt[0]
        if cur == c3:
            break
        chain.append(cur)
        if len(chain) > 8:
            return None, '稠合环过大'
    n = len(chain)
    if n not in ALK_CN:
        return None, '链长 %d 未收录' % n
    # 链上甲基
    subs = {i + 1: [] for i in range(n)}
    for i, a in enumerate(chain):
        for x in m.GetAtomWithIdx(a).GetNeighbors():
            if x.GetIdx() not in s:
                subs[i + 1].append(x.GetSymbol())
    def apply(seq):
        loc = {}
        for pos, sib in enumerate(seq):
            for _ in sib:
                loc[pos + 1] = loc.get(pos + 1, 0) + 1
        return loc
    fwd = apply([subs[i + 1] for i in range(n)])
    bwd = apply([subs[n - i] for i in range(n)])
    def key(x):
        arr = []
        for p in sorted(x):
            arr += [p] * x[p]
        return tuple(arr)
    use = fwd if key(fwd) <= key(bwd) else bwd
    tot = sum(use.values())
    lobs = ','.join(str(p) for p in sorted(use) for _ in range(use[p]))
    if tot:
        # 丁烷-1,4-二基: 母体烷烃碳数 = 链长 n, 两个接点分别是 1 和 n
        cn = '%s-%s%s-1,%d-二基' % (lobs, NUM_CN.get(tot, '多'), '甲基' + ALK_CN[n], n)
        en = '%s-%s-1,%d-diyl' % (lobs, {1: 'methyl', 2: 'dimethyl', 3: 'trimethyl',
                                         4: 'tetramethyl'}.get(tot, 'polymethyl') + ALK_EN[n], n)
    else:
        cn = '%s-1,%d-二基' % (ALK_CN[n], n)
        en = '%s-1,%d-diyl' % (ALK_EN[n], n)
    return (cn, en), None


def build(m, d):
    iset, bset = set(d['imid']), set(d['benz'])
    groups = []          # dict(locs=[..], cn, en, simple)
    if d['ann']:
        # 稠合饱和环: 2/3 位由二价桥基闭合, 不用两个独立取代基
        g, why = bridge_group(m, d)
        if g is None:
            return None, why
        groups.append(dict(locs=[2, 3], cn=g[0], en=g[1], simple=False, divalent=True))
    else:
        f2 = frags(m, iset, d['c2'])
        f3 = frags(m, iset, d['c3'])
        if len(f2) != 1 or len(f3) != 1:
            return None, '咪唑位取代基数异常'
        if f2[0] not in IMID:
            return None, '未收录咪唑取代基 %s' % f2[0]
        if f3[0] not in IMID:
            return None, '未收录咪唑取代基 %s' % f3[0]
        a, b = IMID[f2[0]], IMID[f3[0]]
        if a[0] == b[0]:
            groups.append(dict(locs=[2, 3], cn=a[0], en=a[1], simple=a[2]))
        else:
            groups.append(dict(locs=[2], cn=a[0], en=a[1], simple=a[2]))
            groups.append(dict(locs=[3], cn=b[0], en=b[1], simple=b[2]))
    for at, lc in d['loc'].items():
        fs = frags(m, bset, at)
        if not fs:
            continue
        if len(fs) != 1:
            return None, '苯环位 %d 取代基数异常' % lc
        if fs[0] not in BENZ:
            return None, '未收录苯环取代基 %s' % fs[0]
        z = BENZ[fs[0]]
        groups.append(dict(locs=[lc], cn=z[0], en=z[1], simple=z[2]))

    # ★ 同名取代基全量合并: 如 3-甲基 + 5-甲基 -> 3,5-二甲基(旧版只在 2/3 位之间合并)
    merged, idx = [], {}
    for g in groups:
        k = g['cn']
        if g.get('divalent'):
            merged.append(dict(locs=list(g['locs']), cn=g['cn'], en=g['en'],
                               simple=False, divalent=True)); continue
        if k in idx:
            merged[idx[k]]['locs'].extend(g['locs'])
        else:
            idx[k] = len(merged)
            merged.append(dict(locs=list(g['locs']), cn=g['cn'], en=g['en'], simple=g['simple']))
    groups = merged
    for g in groups:
        g['locs'] = sorted(set(g['locs']))

    # 中文: 位次升序
    cn_parts = []
    for g in sorted(groups, key=lambda x: min(x['locs'])):
        locs = ','.join(str(x) for x in g['locs'])
        if g.get('divalent'):
            cn_parts.append('%s-(%s)' % (locs, g['cn']))
            continue
        if len(g['locs']) == 1:
            cn_parts.append('%s-%s' % (locs, wrap_cn(g['cn'])))
        else:
            if g['simple']:
                cn_parts.append('%s-二%s' % (locs, g['cn']))
            else:
                cn_parts.append('%s-双%s' % (locs, wrap_cn(g['cn'])))
    cn = '-'.join(cn_parts) + PARENT_CN

    # 英文: 基名字母序
    en_parts = []
    for g in sorted(groups, key=lambda x: ('zzz' + alpha_key(x['en'])) if x.get('divalent') else alpha_key(x['en'])):
        locs = ','.join(str(x) for x in g['locs'])
        if g.get('divalent'):
            en_parts.append('%s-(%s)' % (locs, g['en']))
            continue
        if len(g['locs']) == 1:
            en_parts.append('%s-%s' % (locs, wrap_en(g['en'])))
        else:
            if g['simple']:
                en_parts.append('%s-di%s' % (locs, g['en']))
            else:
                en_parts.append('%s-bis(%s)' % (locs, g['en']))
    en = '-'.join(en_parts) + PARENT_EN
    return (cn, en), None


def main():
    arr = json.load(open(DATA, encoding='utf-8'))
    ok, skip, err = 0, 0, []
    names_cn, names_en = {}, {}
    out = {}
    for it in arr:
        m = Chem.MolFromSmiles(it['s'])
        if m is None:
            err.append((it['code'], 'SMILES 无效')); continue
        d = locate(m)
        if d is None:
            err.append((it['code'], '母核识别失败')); continue
        r, why = build(m, d)
        if r is None:
            err.append((it['code'], why)); continue
        cn, en = r
        out[it['code']] = (cn, en)
        names_cn.setdefault(cn, set()).add(it['s'])
        names_en.setdefault(en, set()).add(it['s'])
        ok += 1
    print('已命名 %d | 稠合跳过 %d | 失败 %d' % (ok, skip, len(err)))
    for e in err[:10]:
        print('  ', e)
    print('中文名 %d 个 / 结构 %d 个 -> 同名异构 %d'
          % (len(names_cn), ok, sum(1 for k, v in names_cn.items() if len(v) > 1)))
    print('英文名 %d 个 / 结构 %d 个 -> 同名异构 %d'
          % (len(names_en), ok, sum(1 for k, v in names_en.items() if len(v) > 1)))
    print('\n样例:')
    for c in list(out)[:3]:
        print('  ', out[c][0])
        print('  ', out[c][1])
    # 校验锚点
    KEY = 'HILVDFPRMXUTQB'
    byk = {it['x']['inchikey'].split('-')[0]: it['code'] for it in arr if 'x' in it}
    if KEY in byk:
        c = byk[KEY]
        print('\n锚点 %s (CSD 名为 7-methoxy-2,3-diphenyl...):' % c)
        print('   本命名器 ->', out.get(c))
    json.dump(out, open('C:/Users/bc/cocrystal/shard13_names.json', 'w', encoding='utf-8'),
              ensure_ascii=False, indent=0)


if __name__ == '__main__':
    main()

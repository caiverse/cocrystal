# -*- coding: utf-8 -*-
"""分片 13（咪唑并[2,1-b][1,3]苯并噻唑）命名前期分析:
   ① 校验母核识别; ② 枚举咪唑 2/3 位与苯环 5~8 位的所有实际取代基; ③ 分出稠合饱和环那批。
   位标定案依据(CSD EntryId 12342 的 InChIKey HILVDFPRMXUTQB == 库内 CC-J2fmcLXKs):
     咪唑 N1, C2, C3, N4(桥头), C4a, 苯环 C5~C8, C8a, S9, C9a
     苯并噻唑位次 -> 产物位次: 4->5, 5->6, 6->7, 7->8
"""
import json
from collections import Counter
from rdkit import Chem, RDLogger
RDLogger.DisableLog('rdApp.*')

DATA = 'C:/Users/bc/cocrystal/search/data/products.13.json'
BOND = Chem.BondType.SINGLE


def locate(m):
    """返回 dict:
       imid 5 元环原子, benz 苯环原子, S, bN(桥头N), n1(咪唑非桥头N),
       c2, c3(咪唑 2/3 位碳), c4a/c8a(苯环两个稠合碳), loc{苯碳: 5..8},
       ann 是否稠合了额外饱和环
    """
    ri = m.GetRingInfo()
    rings = [list(r) for r in ri.AtomRings()]
    # S 必须取"环内硫"(甲砜基 SO2Me 也含 S, 不能只按元素筛)
    Ss = [a for a in range(m.GetNumAtoms())
          if m.GetAtomWithIdx(a).GetSymbol() == 'S' and m.GetAtomWithIdx(a).IsInRing()]
    if len(Ss) != 1:
        return None
    S = Ss[0]
    # 噻唑环: 含 S 且含 N 的 5 元环
    thia = None
    for r in rings:
        if len(r) != 5 or S not in r:
            continue
        if any(m.GetAtomWithIdx(a).GetSymbol() == 'N' for a in r):
            thia = r
            break
    if thia is None:
        return None
    # 咪唑环: 另一个 5 元环, 含 2 个 N, 且与噻唑环共享 2 个原子
    imid = None
    for r in rings:
        if len(r) != 5 or r is thia or S in r:
            continue
        ns = [a for a in r if m.GetAtomWithIdx(a).GetSymbol() == 'N']
        if len(ns) == 2 and len(set(r) & set(thia)) == 2:
            imid = r
            break
    if imid is None:
        return None
    # 苯环: 6 元全碳环, 同时含“与 S 相连的碳”和“与桥头 N 相连的碳”
    bN = None
    for a in thia:
        if m.GetAtomWithIdx(a).GetSymbol() == 'N':
            bN = a
    if bN is None:
        return None
    benz = None
    for r in rings:
        if len(r) != 7 - 1:
            continue
        if not all(m.GetAtomWithIdx(a).GetSymbol() == 'C' for a in r):
            continue
        hasS = any(S in [x.GetIdx() for x in m.GetAtomWithIdx(a).GetNeighbors()] for a in r)
        hasN = any(bN in [x.GetIdx() for x in m.GetAtomWithIdx(a).GetNeighbors()] for a in r)
        if hasS and hasN:
            benz = r
            break
    if benz is None:
        return None
    bset = set(benz)
    c8a = next((x.GetIdx() for x in m.GetAtomWithIdx(S).GetNeighbors() if x.GetIdx() in bset), None)
    c4a = next((x.GetIdx() for x in m.GetAtomWithIdx(bN).GetNeighbors() if x.GetIdx() in bset), None)
    if c4a is None or c8a is None:
        return None
    # 咪唑 2/3 位: 环内碳去掉与 S 相连的那个
    ic = [a for a in imid if m.GetAtomWithIdx(a).GetSymbol() == 'C']
    fusion_c = [a for a in ic if any(x.GetIdx() == S for x in m.GetAtomWithIdx(a).GetNeighbors())]
    cand = [a for a in ic if a not in fusion_c]
    if len(cand) != 2:
        return None
    n1 = [a for a in imid if m.GetAtomWithIdx(a).GetSymbol() == 'N' and a != bN]
    if len(n1) != 1:
        return None
    n1 = n1[0]
    def nb_in(a, s):
        return {x.GetIdx() for x in m.GetAtomWithIdx(a).GetNeighbors()} & s
    c2 = next((a for a in cand if n1 in nb_in(a, {n1})), None)
    # 上面写法恒真; 直接判邻居含 n1
    c2 = next((a for a in cand if n1 in [x.GetIdx() for x in m.GetAtomWithIdx(a).GetNeighbors()]), None)
    if c2 is None:
        return None
    c3 = [a for a in cand if a != c2][0]
    # 苯环 4 个可取代位: 从 c4a 出发, 先走非 c8a 方向
    adj = {a: [x.GetIdx() for x in m.GetAtomWithIdx(a).GetNeighbors() if x.GetIdx() in bset] for a in benz}
    cur, prev, order = c4a, None, []
    for _ in range(len(benz)):
        order.append(cur)
        nxt = [x for x in adj[cur] if x != prev]
        if cur == c4a and len(nxt) > 1:
            nxt = [x for x in nxt if x != c8a]
        if not nxt:
            break
        prev, cur = cur, nxt[0]
    if len(order) != 6 or order[0] != c4a or order[5] != c8a:
        return None
    loc = {order[i]: i + 4 for i in range(1, 5)}   # btz C4..C7 -> 5..8
    # 是否稠合了额外饱和环: 存在一个同时含 c2 与 c3 的环(非咪唑环本身)。
    #   不能只看"c2/c3 有环外环邻居"—— 挂一个苯基也满足, 会把 256 条非环二酮全判成稠合。
    ann = any(c2 in r and c3 in r and set(r) != set(imid) for r in rings)
    return dict(imid=imid, benz=benz, S=S, bN=bN, n1=n1, c2=c2, c3=c3,
                c4a=c4a, c8a=c8a, loc=loc, ann=ann)


def frag_of(m, ring_atoms, idx):
    outs = [x.GetIdx() for x in m.GetAtomWithIdx(idx).GetNeighbors() if x.GetIdx() not in ring_atoms]
    if not outs:
        return None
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


def main():
    arr = json.load(open(DATA, encoding='utf-8'))
    imid_subs, benz_subs = Counter(), Counter()
    bad, ann = [], 0
    for it in arr:
        m = Chem.MolFromSmiles(it['s'])
        if m is None:
            bad.append((it['code'], 'SMILES 无效')); continue
        d = locate(m)
        if d is None:
            bad.append((it['code'], '母核识别失败')); continue
        if d['ann']:
            ann += 1
            continue
        iset, bset = set(d['imid']), set(d['benz'])
        for a in (d['c2'], d['c3']):
            f = frag_of(m, iset, a)
            if not f:
                bad.append((it['code'], '咪唑碳 %d 无取代基' % a)); continue
            for x in f:
                imid_subs[x] += 1
        for a in d['loc']:
            f = frag_of(m, bset, a)
            if f:
                for x in f:
                    benz_subs[x] += 1
    print('总 %d | 稠合饱和环 %d | 异常 %d' % (len(arr), ann, len(bad)))
    for b in bad[:15]:
        print('  ', b)
    print('\n=== 咪唑 2/3 位取代基 (%d 种) ===' % len(imid_subs))
    for k, v in imid_subs.most_common():
        print('  %-58s %d' % (k, v))
    print('\n=== 苯环 5~8 位取代基 (%d 种) ===' % len(benz_subs))
    for k, v in benz_subs.most_common():
        print('  %-58s %d' % (k, v))


if __name__ == '__main__':
    main()

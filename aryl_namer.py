# -*- coding: utf-8 -*-
"""R3：N'-<试剂名> 尾巴按 SMILES 重算取代基名。

背景：这一族来自「氨基苯甲醛/氨基苯甲酸」做胺组分，产物里那个 NH2 变成了
连接 N' 的桥氮，芳环上真正剩下的是 CHO / COOH / NH2 / OH / SH。
旧名直接照抄试剂名（N'-3-氨基苯甲醛），英文照抄成 (3-aminophenyl)，
与结构不符 —— 实测 products.350 里「3-氨基苯甲醛」那批结构是 3-甲酰基苯基。

做法：找到 N' 那个氮（连两个芳环的仲胺），逐原子判官能团、沿环走位次，
重写为 (3-甲酰基苯基) / (3-carboxyphenyl)。
"""
from rdkit import Chem, RDLogger
RDLogger.DisableLog('rdApp.*')


def classify(mol, a):
    """原子级判取代基，返回 (中文, 英文) 或 None。"""
    s, i = a.GetSymbol(), a.GetIdx()
    if s == 'N' and a.GetDegree() == 1 and a.GetTotalNumHs() == 2:
        return ('氨基', 'amino')
    if s == 'O' and a.GetDegree() == 1 and a.GetTotalNumHs() == 1:
        return ('羟基', 'hydroxy')
    if s == 'S' and a.GetDegree() == 1 and a.GetTotalNumHs() == 1:
        return ('巯基', 'mercapto')
    if s == 'C':
        dbl, oth = [], []
        for n in a.GetNeighbors():
            if n.GetSymbol() != 'O':
                continue
            b = mol.GetBondBetweenAtoms(i, n.GetIdx())
            (dbl if b.GetBondTypeAsDouble() == 2.0 else oth).append(n.GetIdx())
        if dbl:
            if a.GetTotalNumHs() == 1:
                return ('甲酰基', 'formyl')
            for j in oth:
                o = mol.GetAtomWithIdx(j)
                if o.GetTotalNumHs() >= 1 or o.GetFormalCharge() == -1:
                    return ('羧基', 'carboxy')
        if a.GetDegree() == 1 and a.GetTotalNumHs() == 3:
            return ('甲基', 'methyl')
    return None


def ring_order(mol, ring, start):
    """以 start 为 1 号沿环走一圈，返回两种走向的 {原子idx: 位次}。"""
    nb = {a: [n.GetIdx() for n in mol.GetAtomWithIdx(a).GetNeighbors() if n.GetIdx() in ring]
          for a in ring}
    out = []
    for first in nb[start]:
        order, prev, cur = [start, first], start, first
        while len(order) < len(ring):
            nxt = [x for x in nb[cur] if x != prev]
            if not nxt:
                break
            prev, cur = cur, nxt[0]
            order.append(cur)
        if len(order) == len(ring):
            out.append({a: i + 1 for i, a in enumerate(order)})
    return out or None


def aryl_of_nprime(mol):
    """返回 ({位次: (zh, en)}) 或 None。

    候选 = 任一「连两个芳环的仲胺氮」上带额外取代基的芳环。
    这一族来自氨基苯甲醛/氨基苯甲酸，所以优先取带 甲酰基/羧基 的那个；
    若唯一性无法确定（多个候选或没有特征基）就返回 None —— 宁可不动名。
    """
    ri = mol.GetRingInfo()
    cands = []
    for at in mol.GetAtoms():
        if at.GetSymbol() != 'N' or at.GetDegree() != 2 or at.GetTotalNumHs() != 1:
            continue
        ar = [n for n in at.GetNeighbors() if n.GetIsAromatic()]
        if len(ar) != 2:
            continue
        for anchor in ar:
            for r in ri.AtomRings():
                if anchor.GetIdx() not in r or len(r) != 6:
                    continue
                if not all(mol.GetAtomWithIdx(i).GetIsAromatic() for i in r):
                    continue
                ring = set(r)
                subs, bad = {}, 0
                for i in ring:
                    for n in mol.GetAtomWithIdx(i).GetNeighbors():
                        if n.GetIdx() in ring or n.GetIdx() == at.GetIdx():
                            continue
                        c = classify(mol, n)
                        if c:
                            subs[i] = c
                        else:
                            bad += 1
                if bad or not subs:
                    continue
                best = None
                for order in ring_order(mol, ring, anchor.GetIdx()) or []:
                    cand = {order[i]: c for i, c in subs.items()}
                    key = tuple(sorted(cand))
                    if best is None or key < best[0]:
                        best = (key, cand)
                if best:
                    cands.append(best[1])
    if not cands:
        return None
    feat = [c for c in cands
            if any(zh in ('甲酰基', '羧基') for zh, _ in c.values())]
    pool = feat or cands
    return pool[0] if len(pool) == 1 else None


def fmt(subs, zh=True):
    if not subs:
        return ''
    return '-'.join('%d-%s' % (loc, (zh_s if zh else en_s))
                    for loc, (zh_s, en_s) in sorted(subs.items()))


if __name__ == '__main__':
    import sys
    for s in sys.argv[1:]:
        m = Chem.MolFromSmiles(s)
        r = aryl_of_nprime(m)
        print(s, '->', (fmt(r), fmt(r, False)) if r else None)

# -*- coding: utf-8 -*-
"""分析 [*] 取代基片段：母环、连接点、环上取代基的正确位次。

只做「读数」，不做命名——命名由人工表决定，本模块负责校验位次是否对得上。
"""
import json
import collections
from rdkit import Chem, RDLogger

RDLogger.DisableLog('rdApp.*')

SUB = [
    ('[*]C(F)(F)F', '三氟甲基'),
    ('[*]C(=O)OC', '甲氧羰基'),
    ('[*]C(=O)O', '羧基'),
    ('[*]C(=O)C', '乙酰基'),
    ('[*]C#N', '氰基'),
    ('[*][N+](=O)[O-]', '硝基'),
    ('[*]S(N)(=O)=O', '氨磺酰基'),
    ('[*]S(=O)(=O)C', '甲磺酰基'),
    ('[*]OC', '甲氧基'),
    ('[*]OC(F)(F)F', '三氟甲氧基'),
    ('[*]OCC', '乙氧基'),
    ('[*]O', '羟基'),
    ('[*]N(C)C', '二甲氨基'),
    ('[*]N', '氨基'),
    ('[*]CC', '乙基'),
    ('[*]C(C)C', '异丙基'),
    ('[*]C(C)(C)C', '叔丁基'),
    ('[*]C', '甲基'),
    ('[*]F', '氟'),
    ('[*]Cl', '氯'),
    ('[*]Br', '溴'),
    ('[*]I', '碘'),
    ('[*]OCc1ccccc1', '苄氧基'),
    ('[*]CS(=O)(=O)NC', 'N-甲基甲磺酰胺基'),
]
SUB_C = [(Chem.MolFromSmarts(s), zh) for s, zh in SUB if Chem.MolFromSmarts(s)]

PARENT = {
    'c1ccccc1': '苯',
    'c1ccccn1': '吡啶',
    'c1cncnc1': '嘧啶',
    'c1cnccn1': '吡嗪',
    'c1ccnnc1': '哒嗪',
}


def ring_cycle(mol, ring):
    """按成环顺序返回原子序列（两个方向）"""
    ring = set(ring)
    start = ring.pop()
    out = [start]
    prev = None
    cur = start
    while True:
        nxt = [n.GetIdx() for n in mol.GetAtomWithIdx(cur).GetNeighbors() if n.GetIdx() in ring]
        nxt = [i for i in nxt if i != prev]
        if not nxt:
            break
        prev, cur = cur, nxt[0]
        if cur == start:
            break
        out.append(cur)
    return out


def sub_name(mol, atom_idx, skip_ring):
    """取某原子的环外取代基名"""
    a = mol.GetAtomWithIdx(atom_idx)
    subs = [n for n in a.GetNeighbors() if n.GetIdx() not in skip_ring]
    names = []
    for s in subs:
        em = Chem.RWMol(mol)
        d = em.AddAtom(Chem.Atom(0))
        em.AddBond(d, s.GetIdx(), Chem.BondType.SINGLE)
        em.RemoveBond(atom_idx, s.GetIdx())
        f = em.GetMol()
        try:
            Chem.SanitizeMol(f)
        except Exception:
            names.append('?')
            continue
        m = None
        for p in Chem.GetMolFrags(f, asMols=True, sanitizeFrags=False):
            if any(x.GetAtomicNum() == 0 for x in p.GetAtoms()):
                m = p
        if m is None:
            names.append('?')
            continue
        hit = None
        for q, zh in SUB_C:
            # 必须整体匹配：取代基片段就是该基团本身，不许有剩余原子
            if m.GetNumAtoms() == q.GetNumAtoms() and m.HasSubstructMatch(q):
                hit = zh
                break
        names.append(hit or Chem.MolToSmiles(m))
    return names


def analyse(frag):
    mol = Chem.MolFromSmiles(frag)
    if mol is None:
        return None
    dummy = [a for a in mol.GetAtoms() if a.GetAtomicNum() == 0]
    if not dummy:
        return None
    d = dummy[0]
    att = d.GetNeighbors()[0]
    ri = mol.GetRingInfo()
    rings = [r for r in ri.AtomRings() if att.GetIdx() in r]
    if not rings:
        return {'frag': frag, 'kind': 'chain', 'att': att.GetSymbol()}
    ring = min(rings, key=len)
    order = ring_cycle(mol, ring)
    ring_set = set(order)
    all_ring = {i for r in ri.AtomRings() for i in r}
    # 以连接点为 1 位，两个方向取取代基位次更小者
    i0 = order.index(att.GetIdx())
    best = None
    for dirn in (1, -1):
        seq = [order[(i0 + dirn * k) % len(order)] for k in range(len(order))]
        loc = []
        for k, idx in enumerate(seq[1:], start=2):
            for nm in sub_name(mol, idx, all_ring):
                loc.append((k, nm))
        key = tuple(sorted(x[0] for x in loc))
        if best is None or key < best[0]:
            best = (key, loc, seq)
    hetero = [(k + 1, mol.GetAtomWithIdx(idx).GetSymbol()) for k, idx in enumerate(best[2])
              if mol.GetAtomWithIdx(idx).GetSymbol() != 'C']
    arom = all(mol.GetAtomWithIdx(i).GetIsAromatic() for i in ring)
    return {'frag': frag, 'kind': 'ring', 'size': len(ring), 'arom': arom,
            'nring': len(ri.AtomRings()), 'attSym': att.GetSymbol(),
            'hetero': hetero, 'subs': best[1]}


if __name__ == '__main__':
    items = json.load(open('C:/Users/bc/AppData/Local/Temp/n1frags.json', encoding='utf-8'))
    for i, o in enumerate(items):
        r = analyse(o['frag'])
        if r is None:
            print('%3d %s 解析失败' % (i, o['frag']))
            continue
        if r['kind'] == 'chain':
            print('%3d %-44s 链式 att=%s' % (i, o['frag'], r.get('att', '?')))
        else:
            print('%3d %-44s 环%d%s n环=%d 杂%s 取代基%s' % (
                i, o['frag'], r['size'], '' if r['arom'] else '(脂)',
                r['nring'], r['hetero'] or '-',
                ', '.join('%d-%s' % (p, n) for p, n in r['subs']) or '-'))

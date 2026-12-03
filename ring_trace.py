# -*- coding: utf-8 -*-
"""打印 [*] 片段的环序列（含杂原子、连接点、稠合情况），供人工定名核对。"""
import json
import sys
from rdkit import Chem, RDLogger

RDLogger.DisableLog('rdApp.*')


def trace(frag):
    mol = Chem.MolFromSmiles(frag)
    if mol is None:
        return 'parse fail'
    d = [a for a in mol.GetAtoms() if a.GetAtomicNum() == 0]
    att = d[0].GetNeighbors()[0]
    ri = mol.GetRingInfo()
    rings = [r for r in ri.AtomRings() if att.GetIdx() in r]
    if not rings:
        return 'chain: *-%s(...)' % att.GetSymbol()
    ring = min(rings, key=len)
    rs = set(ring)
    # 环序
    start = att.GetIdx()
    order = [start]
    prev, cur = None, start
    while True:
        nxt = [n.GetIdx() for n in mol.GetAtomWithIdx(cur).GetNeighbors()
               if n.GetIdx() in rs and n.GetIdx() != prev]
        if not nxt:
            break
        prev, cur = cur, nxt[0]
        if cur == start:
            break
        order.append(cur)
    lab = []
    for idx in order:
        a = mol.GetAtomWithIdx(idx)
        s = a.GetSymbol()
        if not a.GetIsAromatic():
            s = s.lower() + '(sp3)'
        if idx == start:
            s = '[' + s + ']<ATT'
        lab.append(s)
    # 环外取代基
    ex = []
    for idx in order:
        for n in mol.GetAtomWithIdx(idx).GetNeighbors():
            if n.GetIdx() in rs or n.GetAtomicNum() == 0:
                continue
            em = Chem.RWMol(mol)
            dd = em.AddAtom(Chem.Atom(0))
            em.AddBond(dd, n.GetIdx(), Chem.BondType.SINGLE)
            em.RemoveBond(idx, n.GetIdx())
            g = em.GetMol()
            try:
                Chem.SanitizeMol(g)
            except Exception:
                ex.append('%s:?' % mol.GetAtomWithIdx(idx).GetSymbol())
                continue
            part = None
            for p in Chem.GetMolFrags(g, asMols=True, sanitizeFrags=False):
                if any(x.GetAtomicNum() == 0 for x in p.GetAtoms()):
                    part = p
            ex.append('@%s->%s' % (mol.GetAtomWithIdx(idx).GetSymbol(), Chem.MolToSmiles(part) if part else '?'))
    nf = len(ri.AtomRings())
    return '-'.join(lab) + ('  环数=%d' % nf) + ('  外挂[%s]' % '; '.join(ex) if ex else '')


if __name__ == '__main__':
    which = sys.argv[1] if len(sys.argv) > 1 else 'ring'
    path = 'C:/Users/bc/AppData/Local/Temp/%sfrags.json' % which
    items = json.load(open(path, encoding='utf-8'))
    for i, o in enumerate(items):
        print('%3d %-44s %s' % (i, o['frag'], trace(o['frag'])))

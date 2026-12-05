# -*- coding: utf-8 -*-
"""独立验证：修复后的结构是否真的与中文名一致（不复用 transform 的内部判断）。"""
import os, json, sys
from rdkit import Chem, RDLogger
from rdkit.Chem import rdMolDescriptors
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fix_imine_site import transform, find_central, DATA, ALD

RDLogger.DisableLog('rdApp.*')

ACE = Chem.MolFromSmarts('[CH3]C(=O)c')
IMIN = Chem.MolFromSmarts('[CX3H1]=[NX2]')


def main():
    rep = json.load(open(os.path.join(DATA, '_audit_imine_site.json'), encoding='utf-8'))
    bad = []
    stat = {'A': 0, 'B': 0}
    for r in rep['rows']:
        code, name = r['code'], r['n']
        nsmi, why = transform(r['s'])
        if nsmi is None:
            bad.append((code, 'transform', why, name))
            continue
        m = Chem.MolFromSmiles(nsmi)
        if m is None:
            bad.append((code, 'new smiles unparsable', '', name))
            continue

        # 1 环上必须有乙酰基
        if not m.GetSubstructMatches(ACE):
            bad.append((code, 'no acetyl on ring', '', name))
            continue

        # 2 剩余的醛基不能落在带乙酰基的那个环上
        ri = m.GetRingInfo()
        rings_of_ace = set()
        for mm in m.GetSubstructMatches(ACE):
            for nb in m.GetAtomWithIdx(mm[2]).GetNeighbors():
                if nb.GetIsAromatic():
                    for k, ring in enumerate(ri.AtomRings()):
                        if nb.GetIdx() in ring:
                            rings_of_ace.add(k)
        clash = False
        for mm in m.GetSubstructMatches(ALD):
            for k, ring in enumerate(ri.AtomRings()):
                if mm[-1] in ring and k in rings_of_ace:
                    clash = True
        if clash:
            bad.append((code, 'aldehyde still on acetyl ring', '', name))
            continue

        # 3 名字与结构类型一致性
        if '亚甲基' in name:
            stat['A'] += 1
            if not m.GetSubstructMatches(IMIN):
                bad.append((code, 'A: no CH=N', '', name))
            if '4-乙酰苯基亚甲基' not in name:
                bad.append((code, 'A: name wording', '', name))
        else:
            stat['B'] += 1
            if '4-乙酰基苯基' not in name:
                bad.append((code, 'B: name wording', '', name))
            # 新结构中心碳须恰带 1 个 H
            cen = []
            for at in m.GetAtoms():
                if at.GetSymbol() != 'C' or at.GetIsAromatic():
                    continue
                if at.GetTotalNumHs() != 1:
                    continue
                nbr = list(at.GetNeighbors())
                if any(x.GetSymbol() == 'N' for x in nbr) and \
                   any(x.GetSymbol() == 'P' or (x.GetIsAromatic() and x.GetSymbol() == 'C') for x in nbr) and \
                   any(x.GetSymbol() == 'C' and x.GetIsAromatic() for x in nbr):
                    cen.append(at.GetIdx())
            if len(cen) < 1:
                bad.append((code, 'B: no CH central', '', name))

        # 4 分子式必须与字段一致
        if rdMolDescriptors.CalcMolFormula(m) != r['f']:
            bad.append((code, 'formula mismatch', rdMolDescriptors.CalcMolFormula(m), name))

    print('A类(亚胺) %d   B类(加成) %d' % (stat['A'], stat['B']))
    print('异常 %d' % len(bad))
    for b in bad[:20]:
        print('  ', b)


if __name__ == '__main__':
    main()

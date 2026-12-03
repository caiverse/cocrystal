#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""残名兜底：按 SMILES 精确改写无法由规则修复的个别产物名（10 条以内）。

来源：'排除' 类醛（4-乙酰苯甲醛 / 2,4-二醛基苯磺酸）在旧命名里生成空片段，
如 `2-)-4,6-二苯基嘧啶`、`3-氯-6-[叉)肼基]哒嗪`。这里按结构直接给名，幂等。
"""
import json, os, re

DATA = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'search', 'data')
P = {
    'O=Cc1cccc(N2C(=O)c3ccccc3C2=O)c1':
        ('N-(3-甲酰基苯基)-1H-异吲哚-1,3(2H)-二酮', 'N-(3-formylphenyl)-1H-isoindole-1,3(2H)-dione'),
    'CC(=O)c1ccc(-c2nc(-c3ccccc3)cc(-c3ccccc3)n2)cc1':
        ('2-(4-乙酰基苯基)-4,6-二苯基嘧啶', '2-(4-acetylphenyl)-4,6-diphenylpyrimidine'),
    'O=S(=O)(O)c1ccc(S(=O)(=O)O)c(-c2nc(-c3ccccc3)cc(-c3ccccc3)n2)c1':
        ('2-(2-甲酰基苯-1,4-二磺酸)-4,6-二苯基嘧啶',
         '2-(2-formylbenzene-1,4-disulfonic acid)-4,6-diphenylpyrimidine'),
    'CC(=O)c1ccc(-c2nc(-c3ccccc3)c(-c3ccccc3)[nH]2)cc1':
        ('2-(4-乙酰基苯基)-4,5-二苯基-1H-咪唑', '2-(4-acetylphenyl)-4,5-diphenyl-1H-imidazole'),
    'O=S(=O)(O)c1ccc(S(=O)(=O)O)c(-c2nc(-c3ccccc3)c(-c3ccccc3)[nH]2)c1':
        ('2-(2-甲酰基苯-1,4-二磺酸)-4,5-二苯基-1H-咪唑',
         '2-(2-formylbenzene-1,4-disulfonic acid)-4,5-diphenyl-1H-imidazole'),
    'O=S(=O)(O)c1ccc(S(=O)(=O)O)c(-c2nc3c4cccnc4c4ncccc4c3[nH]2)c1':
        ('2-(2-甲酰基苯-1,4-二磺酸)-1H-咪唑并[4,5-f][1,10]菲咯啉',
         '2-(2-formylbenzene-1,4-disulfonic acid)-1H-imidazo[4,5-f][1,10]phenanthroline'),
    'CC(=O)c1ccc(-c2nc3c4cccnc4c4ncccc4c3[nH]2)cc1':
        ('2-(4-乙酰基苯基)-1H-咪唑并[4,5-f][1,10]菲咯啉',
         '2-(4-acetylphenyl)-1H-imidazo[4,5-f][1,10]phenanthroline'),
    'Nn1c(-c2cc(S(=O)(=O)O)ccc2S(=O)(=O)O)nnc1-c1cc(S(=O)(=O)O)ccc1S(=O)(=O)O':
        ('4-氨基-3,5-双(2-甲酰基苯-1,4-二磺酸)-4H-1,2,4-三唑',
         '4-amino-3,5-bis(2-formylbenzene-1,4-disulfonic acid)-4H-1,2,4-triazole'),
    'CC(=O)c1ccc(-c2nnc(-c3ccc(C(C)=O)cc3)n2N)cc1':
        ('4-氨基-3,5-双(4-乙酰基苯基)-4H-1,2,4-三唑',
         '4-amino-3,5-bis(4-acetylphenyl)-4H-1,2,4-triazole'),
    'O=S(=O)(O)c1ccc(S(=O)(=O)O)c(C=NNc2ccc(Cl)nn2)c1':
        ('3-氯-6-[(2-甲酰基苯-1,4-二磺酸亚甲基)肼基]哒嗪',
         '3-chloro-6-[(2-formylbenzene-1,4-disulfonic acid methylene)hydrazinyl]pyridazine'),
    'CC(=O)c1ccc(C=NNc2ccc(Cl)nn2)cc1':
        ('3-氯-6-[(4-乙酰基苯亚甲基)肼基]哒嗪',
         '3-chloro-6-[(4-acetylbenzylidene)hydrazinyl]pyridazine'),
}


def main():
    man = json.load(open(os.path.join(DATA, 'products.manifest.json'), encoding='utf-8'))
    n = 0
    for s in man['shards']:
        p = os.path.join(DATA, s)
        rs = json.load(open(p, encoding='utf-8'))
        ch = 0
        for r in rs:
            t = P.get(r.get('s'))
            if t and (r['n'], r['e']) != t:
                r['n'], r['e'] = t
                ch += 1
        if ch:
            tmp = p + '.tmp'
            with open(tmp, 'w', encoding='utf-8') as f:
                json.dump(rs, f, ensure_ascii=False, separators=(',', ':'))
            os.replace(tmp, p)
            print('%s 改 %d' % (s, ch))
            n += ch
    print('合计 %d' % n)


if __name__ == '__main__':
    main()

# -*- coding: utf-8 -*-
"""快速定位 prepush_audit 分片级 FAIL 的原因（不跑渲染闸门）"""
import json, os, sys
sys.path.insert(0, 'C:/Users/bc/cocrystal')
import prepush_audit as P

DATA = 'C:/Users/bc/cocrystal/search/data'
shards = [int(x) for x in sys.argv[1:]] or list(range(458, 482))
tot_bad = 0
for i in shards:
    p = os.path.join(DATA, 'products.%d.json' % i)
    if not os.path.exists(p):
        print(i, '缺失'); continue
    rs = json.load(open(p, encoding='utf-8'))
    bad_shape = bad_code = bad_name = 0
    samp = []
    for r in rs:
        c = r.get('code', '')
        if not P.CODE_RE.match(c):
            bad_shape += 1
            if len(samp) < 4: samp.append(('CODE-SHAPE', c, r.get('n', '')[:40]))
        ik = P.inchikey_from_smiles(r.get('s', ''))
        base = P.make_code(ik) if ik else ''
        if ik and c != base and not c.startswith(base + '-'):
            bad_code += 1
            if len(samp) < 4: samp.append(('CODE-SEM', c, base))
        for key in ('n', 'e'):
            v = r.get(key, '')
            if P.BAD_NAME_RE.search(v) or P.BAD_NAME_RE2.search(v):
                bad_name += 1
                if len(samp) < 8: samp.append(('NAME-' + key, v[:90], ''))
            elif not P.paren_ok(v):
                bad_name += 1
                if len(samp) < 8: samp.append(('PAREN-' + key, v[:90], ''))
    smis = {r['s'] for r in rs}
    ens = {r.get('e', '') for r in rs}
    dup_name = len(ens) != len(smis)
    zh2smi = {}
    dup_zh = 0
    ex = []
    for r in rs:
        k, s = r.get('n', ''), r.get('s', '')
        if k in zh2smi and zh2smi[k] != s:
            dup_zh += 1
            if len(ex) < 3: ex.append(k[:70])
        zh2smi.setdefault(k, s)
    flag = bad_shape or bad_code or bad_name or dup_name or dup_zh
    tot_bad += bool(flag)
    print('分片 %d | %d 条 | 码形 %d | 码语义 %d | 名称 %d | 英文名非一一 %s(%d/%d) | 中文同名异构 %d %s'
          % (i, len(rs), bad_shape, bad_code, bad_name, dup_name, len(ens), len(smis), dup_zh,
             '← FAIL' if flag else 'ok'))
    for s in samp[:5]: print('     ', s)
    for e in ex: print('      同名:', e)
print('异常分片数', tot_bad)

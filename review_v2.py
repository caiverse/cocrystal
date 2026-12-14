# -*- coding: utf-8 -*-
"""抽取 fix_names_v2 改动样例供人工核对"""
import json, os, random, collections, importlib.util
spec = importlib.util.spec_from_file_location('f', r'C:/Users/bc/cocrystal/fix_names_v2.py')
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
BASE = r'C:/Users/bc/cocrystal/search/data'
man = json.load(open(os.path.join(BASE, 'products.manifest.json'), encoding='utf-8'))
random.seed(7)
pool = collections.defaultdict(list)
for sh in man['shards']:
    for r in json.load(open(os.path.join(BASE, sh), encoding='utf-8')):
        n2, e2, nt = m.fix_pair(r.get('n', ''), r.get('e', ''))
        if n2 != r['n'] or e2 != r['e']:
            key = '+'.join(sorted(set(x.split('=')[0] for x in nt)))
            pool[key].append((r['g'], r['n'], n2, r['e'], e2))
for k, v in pool.items():
    print('==== %s  %d' % (k, len(v)))
    for g, a1, a2, b1, b2 in random.sample(v, min(8, len(v))):
        print('  [%s]' % g)
        print('   - ', a1[:150])
        print('   + ', a2[:150])
        print('   - ', b1[:150])
        print('   + ', b2[:150])

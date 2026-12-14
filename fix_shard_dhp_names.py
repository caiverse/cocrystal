# -*- coding: utf-8 -*-
"""全库分片修补：地平水解库重复片段残缺名（2026-12-03）

规则见 地平类全水解_产物库/fix_dhp_names.py：
  N-(2-氯-5-(三氟甲基)苯基)-氯-5-(三氟甲基)苯基)-氯-5-(三氟甲基)苯基)-2,6-…
  -> N-(2-氯-5-(三氟甲基)苯基)-2,6-…
只改 n/e 字符串，不动 s/f/code/m。原子写回，并同步 products.manifest.json 的 bytes。
"""
import json, os, re, sys

DATA = r'C:/Users/bc/cocrystal/search/data'


def balanced(s):
    return s.count('(') == s.count(')') and s.count('（') == s.count('）')


def repair(name):
    if not name or balanced(name):
        return name
    i = name.find('(')
    if i < 0:
        return name
    d = 0
    j = -1
    for k in range(i, len(name)):
        c = name[k]
        if c == '(':
            d += 1
        elif c == ')':
            d -= 1
            if d == 0:
                j = k
                break
    if j < 0:
        return name
    cut = -1
    for k in range(j + 1, len(name) - 2):
        if name[k] == ')' and name[k + 1] == '-' and name[k + 2].isdigit():
            cut = k + 1
            break
    if cut < 0:
        return name
    out = name[:j + 1] + name[cut:]
    return out if balanced(out) else name


def main():
    mp = os.path.join(DATA, 'products.manifest.json')
    man = json.load(open(mp, encoding='utf-8'))
    total = fixed = 0
    changed = []
    for idx, sh in enumerate(man['shards']):
        p = os.path.join(DATA, sh)
        arr = json.load(open(p, encoding='utf-8'))
        n = 0
        for r in arr:
            for k in ('n', 'e'):
                v = r.get(k, '')
                t = repair(v)
                if t != v:
                    r[k] = t
                    n += 1
        total += len(arr)
        if n:
            tmp = p + '.tmp'
            with open(tmp, 'w', encoding='utf-8') as f:
                json.dump(arr, f, ensure_ascii=False, separators=(',', ':'))
            os.replace(tmp, p)
            fixed += n
            changed.append(idx)
            print('%-28s 修 %5d 处' % (sh, n), flush=True)
    print('分片 %d ｜ 记录 %d ｜ 修 %d 处' % (len(man['shards']), total, fixed))
    # 同步字节数
    for idx in changed:
        man['bytes'][idx] = os.path.getsize(os.path.join(DATA, man['shards'][idx]))
    with open(mp, 'w', encoding='utf-8') as f:
        json.dump(man, f, ensure_ascii=False, indent=2)
    print('manifest bytes 已同步 %d 个分片' % len(changed))


if __name__ == '__main__':
    main()

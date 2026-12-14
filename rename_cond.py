# -*- coding: utf-8 -*-
"""把「A缩B」式旧名重建成系统名（酰腙 / 氨基脲两族）。

验收口径（用户既定规则）：
  · 带 "-"/"(" 的取代前缀必须加括号 → (2-甲基苯基)亚甲基
  · 简单基团裸写 → 苯基亚甲基
  · 一个结构一个名
"""
import json, re, sys, collections

DATA = 'search/data/'

# ── 30 个无法用规则解析的醛名，按结构逐个定取代基与位次 ────────────────────
SPECIAL = {
    '2,4-二羟基嘧啶-5-甲醛（尿嘧啶醛）': '2,4-二氧代-1,2,3,4-四氢嘧啶-5-基',
    '2,4-二醛基苯磺酸（期望排除）': '2,5-二磺基苯基',
    '2-甲酰基苯并咪唑': '1H-苯并咪唑-2-基',
    '3,5-二甲氧基-4-羟基苯甲醛（丁香醛）': '4-羟基-3,5-二甲氧基苯基',
    '3-醛基邻苯二磺酸': '2,3-二磺基苯基',
    '4-(甲酰基苯基)乙酸乙酯': '4-[(乙氧羰基)甲基]苯基',
    '4-乙酰苯甲醛（排除，酮）': '4-乙酰基苯基',
    '4-甲酰基二苯并噻吩': '二苯并噻吩-4-基',
    '4-甲酰基苯甲酸乙酯': '4-乙氧羰基苯基',
    '4-醛基苯磺酸': '4-磺基苯基',
    '5-氟香草醛': '5-氟-4-羟基-3-甲氧基苯基',
    '5-氯香草醛': '5-氯-4-羟基-3-甲氧基苯基',
    '5-甲基香草醛': '4-羟基-3-甲氧基-5-甲基苯基',
    '5-硝基藜芦醛': '3,4-二甲氧基-5-硝基苯基',
    '5-硝基香兰素': '4-羟基-3-甲氧基-5-硝基苯基',
    '5-碘香草醛': '4-羟基-5-碘-3-甲氧基苯基',
    '5-醛基-2-氯苯磺酸': '3-氯-2-磺基苯基',
    '5-醛基-2-甲基苯磺酸': '3-甲基-2-磺基苯基',
    '5-醛基-2-甲氧基苯磺酸': '3-甲氧基-2-磺基苯基',
    '5-醛基-2-羟基苯磺酸': '3-羟基-2-磺基苯基',
    '5-醛基呋喃-2-磺酸': '5-磺基呋喃-2-基',
    '6-溴异香草醛': '2-溴-5-羟基-4-甲氧基苯基',
    '6-溴香草醛': '2-溴-4-羟基-5-甲氧基苯基',
    '9-甲酰基吖啶': '吖啶-9-基',
    '乙基香草醛': '3-乙氧基-4-羟基苯基',
    '对甲酰基苯甲酸叔丁酯': '4-叔丁氧羰基苯基',
    '异香草醛': '3-羟基-4-甲氧基苯基',
    '藜芦醛': '3,4-二甲氧基苯基',
    '邻藜芦醛': '2,3-二甲氧基苯基',
    '香草醛': '4-羟基-3-甲氧基苯基',
}
# 英文侧对应的 30 个
SPECIAL_EN = {
    '2,4-二羟基嘧啶-5-甲醛（尿嘧啶醛）': '2,4-dioxo-1,2,3,4-tetrahydropyrimidin-5-yl',
    '2,4-二醛基苯磺酸（期望排除）': '2,5-disulfophenyl',
    '2-甲酰基苯并咪唑': '1H-benzimidazol-2-yl',
    '3,5-二甲氧基-4-羟基苯甲醛（丁香醛）': '4-hydroxy-3,5-dimethoxyphenyl',
    '3-醛基邻苯二磺酸': '2,3-disulfophenyl',
    '4-(甲酰基苯基)乙酸乙酯': '4-[(ethoxycarbonyl)methyl]phenyl',
    '4-乙酰苯甲醛（排除，酮）': '4-acetylphenyl',
    '4-甲酰基二苯并噻吩': 'dibenzothiophen-4-yl',
    '4-甲酰基苯甲酸乙酯': '4-(ethoxycarbonyl)phenyl',
    '4-醛基苯磺酸': '4-sulfophenyl',
    '5-氟香草醛': '5-fluoro-4-hydroxy-3-methoxyphenyl',
    '5-氯香草醛': '5-chloro-4-hydroxy-3-methoxyphenyl',
    '5-甲基香草醛': '4-hydroxy-3-methoxy-5-methylphenyl',
    '5-硝基藜芦醛': '3,4-dimethoxy-5-nitrophenyl',
    '5-硝基香兰素': '4-hydroxy-3-methoxy-5-nitrophenyl',
    '5-碘香草醛': '4-hydroxy-5-iodo-3-methoxyphenyl',
    '5-醛基-2-氯苯磺酸': '3-chloro-2-sulfophenyl',
    '5-醛基-2-甲基苯磺酸': '3-methyl-2-sulfophenyl',
    '5-醛基-2-甲氧基苯磺酸': '3-methoxy-2-sulfophenyl',
    '5-醛基-2-羟基苯磺酸': '3-hydroxy-2-sulfophenyl',
    '5-醛基呋喃-2-磺酸': '5-sulfofuran-2-yl',
    '6-溴异香草醛': '2-bromo-5-hydroxy-4-methoxyphenyl',
    '6-溴香草醛': '2-bromo-4-hydroxy-5-methoxyphenyl',
    '9-甲酰基吖啶': 'acridin-9-yl',
    '乙基香草醛': '3-ethoxy-4-hydroxyphenyl',
    '对甲酰基苯甲酸叔丁酯': '4-(tert-butoxycarbonyl)phenyl',
    '异香草醛': '3-hydroxy-4-methoxyphenyl',
    '藜芦醛': '3,4-dimethoxyphenyl',
    '邻藜芦醛': '2,3-dimethoxyphenyl',
    '香草醛': '4-hydroxy-3-methoxyphenyl',
}
# 英文规则解析不出来的 16 种，逐个手写
SPECIAL_EN.update({
    '1-羟基-2-萘甲醛': '1-hydroxynaphthalen-2-yl',
    '1-萘甲醛': 'naphthalen-1-yl',
    '2-萘甲醛': 'naphthalen-2-yl',
    '9-蒽甲醛': 'anthracen-9-yl',
    '2,6-二氯吡啶-3-甲醛': '2,6-dichloropyridin-3-yl',
    '5-甲基吡啶-2-甲醛': '5-methylpyridin-2-yl',
    '6-甲基吡啶-3-甲醛': '6-methylpyridin-3-yl',
    '2-乙酰氧基苯甲醛': '2-acetoxyphenyl',
    '3-乙酰氧基苯甲醛': '3-acetoxyphenyl',
    '4-乙酰氧基苯甲醛': '4-acetoxyphenyl',
    '2-氰基苯甲醛': '2-cyanophenyl',
    '3-氰基苯甲醛': '3-cyanophenyl',
    '4-氰基苯甲醛': '4-cyanophenyl',
    '2-甲氧羰基苯甲醛': '2-(methoxycarbonyl)phenyl',
    '3-甲氧羰基苯甲醛': '3-(methoxycarbonyl)phenyl',
    '4-甲氧羰基苯甲醛': '4-(methoxycarbonyl)phenyl',
})

RING = '萘|蒽|菲|芘|芴|吖啶'


def aryl_cn(ald):
    """醛中文名 → 芳基中文名（不含外层括号）"""
    n = ald.strip()
    if n in SPECIAL:
        return SPECIAL[n]
    if n == '苯甲醛':
        return '苯基'
    m = re.match(r'^(.+?)苯甲醛$', n)
    if m:
        return m.group(1) + '苯基'
    # 1-萘甲醛 / 2-甲基-1-萘甲醛 → 萘-1-基 / 2-甲基萘-1-基
    m = re.match(r'^(.*?)([0-9]+)-(' + RING + r')甲醛$', n)
    if m:
        pre = (m.group(1) or '').rstrip('-')
        return pre + m.group(3) + '-' + m.group(2) + '-基'
    m = re.match(r'^(.+?)甲醛$', n)
    if m:
        return m.group(1) + '基'
    return None


def _first_group(s):
    """取 N'-( ... ) 里配平后的括号内容（处理 2-(dimethylamino) 这类嵌套）"""
    m = re.match(r"^N'?-\s*[\[\()]", s)
    if not m:
        return None
    i = m.end() - 1
    open_ch = s[i]
    close_ch = {'(': ')', '[': ']'}[open_ch]
    depth = 0
    for j in range(i, len(s)):
        if s[j] == open_ch:
            depth += 1
        elif s[j] == close_ch:
            depth -= 1
            if depth == 0:
                return s[i + 1:j]
    return None


def _split_enz(s):
    """返回 (括号内片段, 括号后的酰肼英文名)"""
    m = re.match(r"^N'?-\s*[\[\()]", s)
    if not m:
        return None, None
    i = m.end() - 1
    open_ch = s[i]
    close_ch = {'(': ')', '[': ']'}[open_ch]
    depth = 0
    for j in range(i, len(s)):
        if s[j] == open_ch:
            depth += 1
        elif s[j] == close_ch:
            depth -= 1
            if depth == 0:
                return s[i + 1:j], s[j + 1:].strip()
    return None, None


def norm_hz(h):
    """酰肼英文名规范化：首字母小写；1-Naphthohydrazide → naphthalene-1-carbohydrazide"""
    h = (h or '').strip().rstrip('.')
    if not h:
        return None
    m = re.match(r'^([0-9]+)-Naphthohydrazide$', h)
    if m:
        h = 'naphthalene-%s-carbohydrazide' % m.group(1)
    else:
        h = h[0].lower() + h[1:]
    # 位次/括号后的首字母小写：3-(Trifluoromethyl)- / 2-Chloro- / )Benzhydrazide
    h = re.sub(r'(?<=[-,;\[\(\)])([A-Z])(?=[a-z])', lambda m: m.group(1).lower(), h)
    return h


def aryl_en(ald, old_en):
    """醛英文名 → 芳基英文名（不含外层括号）。先从旧英文名的括号片段取，再退回规则。"""
    n = ald.strip()
    if n in SPECIAL_EN:
        return SPECIAL_EN[n]
    e = re.sub(r'\s*semicarbazone\s*$', '', (old_en or '').strip(), flags=re.I)
    frag = _first_group(e)
    if frag:
        # 3,5-dihydroxy-4-methoxybenylidene / ...benzylidene → ...phenyl
        frag = re.sub(r'benylidene$', 'phenyl', frag)
        frag = re.sub(r'benzylidene$', 'phenyl', frag)
        # 1,2,4-triazine-3-ylidenemethyl → 1,2,4-triazine-3-yl
        frag = re.sub(r'idenemethyl$', '', frag)
        frag = re.sub(r'methylidene$', '', frag)
        frag = re.sub(r'-$', '', frag).strip()
        if re.search(r'(-yl|phenyl|methyl|naphthyl|pyridyl)$', frag):
            return frag
    m = re.match(r'^(.+?)-?benzaldehyde$', e)
    if m:
        return (m.group(1).rstrip('-') + 'phenyl') if m.group(1) else 'phenyl'
    m = re.match(r'^(.+?)carbaldehyde$', e)
    if m:
        return m.group(1).rstrip('-') + '-yl'
    return None


def wrap(body):
    """按用户规则：带 - / ( 的取代前缀加括号"""
    return '(' + body + ')' if '(' not in body else '[' + body + ']'


def build():
    rows = []
    # ── 酰腙：{肼}缩{醛}酰腙 → N'-[(芳基)亚甲基]{肼}
    for fn in ('products.3.json', 'products.4.json'):
        for r in json.load(open(DATA + fn, encoding='utf-8')):
            seg = [x.strip() for x in r.get('a', '').split(';')]
            if len(seg) != 2:
                rows.append((fn, r, None, None, '原料字段不足'))
                continue
            hz = re.sub(r'\s*\(CAS[^)]*\)', '', seg[0]).strip()
            ald = re.sub(r'\s*\(CAS[^)]*\)', '', seg[1]).strip()
            ac = aryl_cn(ald)
            ae = aryl_en(ald, r.get('e', ''))
            if not ac:
                rows.append((fn, r, None, None, '醛名无法解析:' + ald))
                continue
            cn = "N'-" + wrap(ac + '亚甲基') + hz
            hz_en = norm_hz(_split_enz(r.get('e', ''))[1])
            en = ("N'-" + wrap(ae + 'methylidene') + hz_en) if (ae and hz_en) else None
            rows.append((fn, r, cn, en, ''))
    # ── 氨基脲：{醛}缩氨脲 → 2-[(芳基)亚甲基]肼-1-甲酰胺
    for r in json.load(open(DATA + 'products.114.json', encoding='utf-8')):
        seg = [x.strip() for x in r.get('a', '').split(';')]
        if len(seg) != 2:
            rows.append(('products.114.json', r, None, None, '原料字段不足'))
            continue
        ald = re.sub(r'\s*\(CAS[^)]*\)', '', seg[1]).strip()
        ac = aryl_cn(ald)
        ae = aryl_en(ald, r.get('e', ''))
        if not ac:
            rows.append(('products.114.json', r, None, None, '醛名无法解析:' + ald))
            continue
        cn = '2-' + wrap(ac + '亚甲基') + '肼-1-甲酰胺'
        en = ('2-' + wrap(ae + 'methylidene') + 'hydrazine-1-carboxamide') if ae else None
        rows.append(('products.114.json', r, cn, en, ''))
    return rows


if __name__ == '__main__':
    rows = build()
    bad = [x for x in rows if x[2] is None]
    noen = [x for x in rows if x[2] and x[3] is None]
    print('总记录 %d | 中文生成失败 %d | 英文未生成 %d' % (len(rows), len(bad), len(noen)))
    for x in bad[:10]:
        print('  FAIL', x[0], x[4])
    for x in noen[:10]:
        print('  NO-EN', x[1]['n'])
    # 同名异构检查
    seen = collections.defaultdict(set)
    for fn, r, cn, en, _ in rows:
        if cn:
            seen[cn].add(r['s'])
    dup = {k: v for k, v in seen.items() if len(v) > 1}
    print('改名后同名异构: %d 个名 / %d 条' % (len(dup), sum(len(v) for v in dup.values())))
    for k in list(dup)[:5]:
        print('   ', k)
    if '--write' in sys.argv:
        byfn = collections.defaultdict(list)
        for fn, r, cn, en, _ in rows:
            if cn:
                r['n'] = cn
                if en:
                    r['e'] = en
                byfn[fn].append(r)
        for fn, rs in byfn.items():
            p = DATA + fn
            json.dump(rs, open(p, 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
            print('写回', fn, len(rs))

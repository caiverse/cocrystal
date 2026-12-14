# -*- coding: utf-8 -*-
"""6-巯基嘌呤（6-MP，CAS 6112-76-1）巯基点击产物库：底物、受体表、命名模板。

反应设计（S6 位为唯一亲核中心，S-单烷基化产物；N1/N3/N7/N9 的 N-烷基化副产物不入库）：
  ene      thiol-ene 自由基反马氏加成   S-H + CH2=CH-R      -> S-CH2-CH2-R
  yne      thiol-yne 自由基单加成       S-H + HC#C-R        -> S-CH=CH-R
  halide   碱性 SN2 亲核取代            S-H + X-R           -> S-R + HX
  epoxide  环氧开环（进攻位阻小碳）      S-H + 环氧          -> S-CH2-CH(OH)-R
  snar     缺电子芳杂环 SNAr            S-H + Het-Cl        -> S-Het + HCl

受体一律给 CAS + 中英名 + 完整 SMILES，产物由 RWMol 逐键搭建（不做字符串拼接），
并用「底物 + 受体 − 离去小分子 = 产物」的分子式质量平衡逐条核验。
"""

PUR_CAS = '6112-76-1'
PUR_ZH = '6-巯基嘌呤一水合物'
PUR_EN = '6-mercaptopurine monohydrate'
PUR_SMI = 'Sc1ncnc2[nH]cnc12'          # 记录用无水本体结构（一水合物按本体入结构库）
PUR_F = 'C5H4N4S'
TPL = '*Sc1ncnc2[nH]cnc12'

# (CAS, 中文名, 英文名, SMILES, S 上取代基中文, S 上取代基英文, mode)
RECV = [
    # ---------------------------------------------------------------- A. 取代苯乙烯 / 端烯 / 环烯（thiol-ene）
    ('100-42-5',  '苯乙烯',                 'styrene',                       'C=Cc1ccccc1',                          '2-苯乙基',                    '2-phenylethyl',                 'ene'),
    ('611-15-4',  '2-甲基苯乙烯',            '2-methylstyrene',               'C=Cc1ccccc1C',                         '2-(2-甲基苯基)乙基',           '2-(2-methylphenyl)ethyl',       'ene'),
    ('100-80-1',  '3-甲基苯乙烯',            '3-methylstyrene',               'C=Cc1cccc(C)c1',                       '2-(3-甲基苯基)乙基',           '2-(3-methylphenyl)ethyl',       'ene'),
    ('622-97-9',  '4-甲基苯乙烯',            '4-methylstyrene',               'C=Cc1ccc(C)cc1',                       '2-(4-甲基苯基)乙基',           '2-(4-methylphenyl)ethyl',       'ene'),
    ('612-15-7',  '2-甲氧基苯乙烯',          '2-methoxystyrene',              'C=Cc1ccccc1OC',                        '2-(2-甲氧基苯基)乙基',         '2-(2-methoxyphenyl)ethyl',      'ene'),
    ('637-69-4',  '4-甲氧基苯乙烯',          '4-methoxystyrene',              'C=Cc1ccc(OC)cc1',                      '2-(4-甲氧基苯基)乙基',         '2-(4-methoxyphenyl)ethyl',       'ene'),
    ('1073-67-2', '4-氯苯乙烯',              '4-chlorostyrene',               'C=Cc1ccc(Cl)cc1',                      '2-(4-氯苯基)乙基',             '2-(4-chlorophenyl)ethyl',        'ene'),
    ('2039-82-9', '4-溴苯乙烯',              '4-bromostyrene',                'C=Cc1ccc(Br)cc1',                      '2-(4-溴苯基)乙基',             '2-(4-bromophenyl)ethyl',         'ene'),
    ('405-99-2',  '4-氟苯乙烯',              '4-fluorostyrene',               'C=Cc1ccc(F)cc1',                       '2-(4-氟苯基)乙基',             '2-(4-fluorophenyl)ethyl',        'ene'),
    ('100-13-0',  '4-硝基苯乙烯',            '4-nitrostyrene',                'C=Cc1ccc([N+](=O)[O-])cc1',            '2-(4-硝基苯基)乙基',           '2-(4-nitrophenyl)ethyl',         'ene'),
    ('1746-23-2', '4-叔丁基苯乙烯',          '4-tert-butylstyrene',           'C=Cc1ccc(C(C)(C)C)cc1',                '2-(4-叔丁基苯基)乙基',         '2-(4-tert-butylphenyl)ethyl',    'ene'),
    ('2628-17-3', '4-乙烯基苯酚',            '4-vinylphenol',                 'C=Cc1ccc(O)cc1',                       '2-(4-羟基苯基)乙基',           '2-(4-hydroxyphenyl)ethyl',       'ene'),
    ('',          '3,5-双(三氟甲基)苯乙烯',  '3,5-bis(trifluoromethyl)styrene', 'C=Cc1cc(C(F)(F)F)cc(C(F)(F)F)c1',    '2-[3,5-双(三氟甲基)苯基]乙基',  '2-[3,5-bis(trifluoromethyl)phenyl]ethyl', 'ene'),
    ('827-54-3',  '2-乙烯基萘',              '2-vinylnaphthalene',            'C=Cc1ccc2ccccc2c1',                    '2-(萘-2-基)乙基',              '2-(naphthalen-2-yl)ethyl',       'ene'),
    ('5707-44-8', '4-乙烯基联苯',            '4-vinylbiphenyl',               'C=Cc1ccc(-c2ccccc2)cc1',               '2-(联苯-4-基)乙基',            '2-(biphenyl-4-yl)ethyl',         'ene'),
    ('100-69-6',  '2-乙烯基吡啶',            '2-vinylpyridine',               'C=Cc1ccccn1',                          '2-(吡啶-2-基)乙基',            '2-(pyridin-2-yl)ethyl',          'ene'),
    ('100-43-6',  '4-乙烯基吡啶',            '4-vinylpyridine',               'C=Cc1ccncc1',                          '2-(吡啶-4-基)乙基',            '2-(pyridin-4-yl)ethyl',          'ene'),
    ('695-12-5',  '乙烯基环己烷',            'vinylcyclohexane',              'C=CC1CCCCC1',                          '2-环己基乙基',                 '2-cyclohexylethyl',              'ene'),
    ('592-41-6',  '1-己烯',                  '1-hexene',                      'C=CCCCC',                              '己基',                         'hexyl',                          'ene'),
    ('111-66-0',  '1-辛烯',                  '1-octene',                      'C=CCCCCCCC',                           '辛基',                         'octyl',                          'ene'),
    ('112-41-4',  '1-十二烯',                '1-dodecene',                    'C=CCCCCCCCCCCC',                       '十二烷基',                     'dodecyl',                        'ene'),
    ('142-29-0',  '环戊烯',                  'cyclopentene',                  'C1=CCCC1',                             '环戊基',                       'cyclopentyl',                    'ene'),
    ('110-83-8',  '环己烯',                  'cyclohexene',                   'C1=CCCCC1',                            '环己基',                       'cyclohexyl',                     'ene'),
    ('931-87-3',  '环辛烯',                  'cyclooctene',                   'C1=CCCCCCC1',                          '环辛基',                       'cyclooctyl',                     'ene'),

    # ---------------------------------------------------------------- B. 活化烯（thiol-ene / 硫醇-Michael，S 一律加到 β 碳）
    ('96-33-3',   '丙烯酸甲酯',              'methyl acrylate',               'C=CC(=O)OC',                           '3-甲氧基-3-氧代丙基',          '3-methoxy-3-oxopropyl',          'ene'),
    ('140-88-5',  '丙烯酸乙酯',              'ethyl acrylate',                'C=CC(=O)OCC',                          '3-乙氧基-3-氧代丙基',          '3-ethoxy-3-oxopropyl',           'ene'),
    ('141-32-2',  '丙烯酸丁酯',              'butyl acrylate',                'C=CC(=O)OCCCC',                        '3-丁氧基-3-氧代丙基',          '3-butoxy-3-oxopropyl',           'ene'),
    ('1663-39-4', '丙烯酸叔丁酯',            'tert-butyl acrylate',           'C=CC(=O)OC(C)(C)C',                    '3-叔丁氧基-3-氧代丙基',        '3-tert-butoxy-3-oxopropyl',      'ene'),
    ('818-61-1',  '丙烯酸-2-羟乙酯',         '2-hydroxyethyl acrylate',       'C=CC(=O)OCCO',                         '3-(2-羟乙氧基)-3-氧代丙基',    '3-(2-hydroxyethoxy)-3-oxopropyl', 'ene'),
    ('80-62-6',   '甲基丙烯酸甲酯',          'methyl methacrylate',           'C=C(C)C(=O)OC',                        '3-甲氧基-2-甲基-3-氧代丙基',   '3-methoxy-2-methyl-3-oxopropyl',  'ene'),
    ('107-13-1',  '丙烯腈',                  'acrylonitrile',                 'C=CC#N',                               '2-氰基乙基',                   '2-cyanoethyl',                   'ene'),
    ('79-06-1',   '丙烯酰胺',                'acrylamide',                    'C=CC(N)=O',                            '3-氨基-3-氧代丙基',            '3-amino-3-oxopropyl',            'ene'),
    ('2680-03-7', 'N,N-二甲基丙烯酰胺',      'N,N-dimethylacrylamide',        'C=CC(=O)N(C)C',                        '3-(二甲氨基)-3-氧代丙基',      '3-(dimethylamino)-3-oxopropyl',  'ene'),
    ('78-94-4',   '甲基乙烯基酮',            'methyl vinyl ketone',           'C=CC(C)=O',                            '3-氧代丁基',                   '3-oxobutyl',                     'ene'),
    ('108-31-6',  '马来酸酐',                'maleic anhydride',              'O=C1OC(=O)C=C1',                       '(2,5-二氧代氧戊环-3-基)',      '(2,5-dioxooxolan-3-yl)',         'ene'),
    ('624-48-6',  '马来酸二甲酯',            'dimethyl maleate',              'COC(=O)C=CC(=O)OC',                    '1,2-双(甲氧羰基)乙基',         '1,2-bis(methoxycarbonyl)ethyl',  'ene'),
    ('141-05-9',  '马来酸二乙酯',            'diethyl maleate',               'CCOC(=O)C=CC(=O)OCC',                  '1,2-双(乙氧羰基)乙基',         '1,2-bis(ethoxycarbonyl)ethyl',   'ene'),
    ('930-88-1',  'N-甲基马来酰亚胺',        'N-methylmaleimide',             'CN1C(=O)C=CC1=O',                      '(1-甲基-2,5-二氧代吡咯烷-3-基)', '(1-methyl-2,5-dioxopyrrolidin-3-yl)', 'ene'),
    ('128-53-0',  'N-乙基马来酰亚胺',        'N-ethylmaleimide',              'CCN1C(=O)C=CC1=O',                     '(1-乙基-2,5-二氧代吡咯烷-3-基)', '(1-ethyl-2,5-dioxopyrrolidin-3-yl)', 'ene'),
    ('941-69-5',  'N-苯基马来酰亚胺',        'N-phenylmaleimide',             'O=C1C=CC(=O)N1c1ccccc1',               '(2,5-二氧代-1-苯基吡咯烷-3-基)', '(2,5-dioxo-1-phenylpyrrolidin-3-yl)', 'ene'),

    # ---------------------------------------------------------------- C. 烯丙基化合物（thiol-ene）
    ('107-18-6',  '烯丙醇',                  'allyl alcohol',                 'C=CCO',                                '3-羟基丙基',                   '3-hydroxypropyl',                'ene'),
    ('107-05-1',  '烯丙基氯',                'allyl chloride',                'C=CCCl',                               '3-氯丙基',                     '3-chloropropyl',                 'ene'),
    ('106-95-6',  '烯丙基溴',                'allyl bromide',                 'C=CCBr',                               '3-溴丙基',                     '3-bromopropyl',                  'ene'),
    ('107-11-9',  '烯丙胺',                  'allylamine',                    'C=CCN',                                '3-氨基丙基',                   '3-aminopropyl',                  'ene'),
    ('591-87-7',  '乙酸烯丙酯',              'allyl acetate',                 'C=COC(C)=O',                           '3-乙酰氧基丙基',               '3-acetoxypropyl',                'ene'),
    ('106-92-3',  '烯丙基缩水甘油醚',        'allyl glycidyl ether',          'C=CCOCC1CO1',                          '3-(环氧乙烷-2-基甲氧基)丙基',  '3-(oxiran-2-ylmethoxy)propyl',   'ene'),
    ('513-42-8',  '甲代烯丙醇',              'methallyl alcohol',             'CC(=C)CO',                             '3-羟基-2-甲基丙基',            '3-hydroxy-2-methylpropyl',       'ene'),
    ('300-57-2',  '烯丙基苯',                'allylbenzene',                  'C=CCC1=CC=CC=C1',                      '3-苯丙基',                     '3-phenylpropyl',                 'ene'),

    # ---------------------------------------------------------------- D. 炔（thiol-yne 单加成，反马氏）
    ('536-74-3',  '苯乙炔',                  'phenylacetylene',               'C#Cc1ccccc1',                          '2-苯基乙烯基',                 '2-phenylethenyl',                'yne'),
    ('107-19-7',  '丙炔醇',                  'propargyl alcohol',             'C#CCO',                                '3-羟基丙-1-烯-1-基',           '3-hydroxyprop-1-en-1-yl',        'yne'),
    ('922-67-8',  '丙炔酸甲酯',              'methyl propiolate',             'C#CC(=O)OC',                           '3-甲氧基-3-氧代丙-1-烯-1-基',  '3-methoxy-3-oxoprop-1-en-1-yl',  'yne'),
    ('623-47-2',  '丙炔酸乙酯',              'ethyl propiolate',              'C#CC(=O)OCC',                          '3-乙氧基-3-氧代丙-1-烯-1-基',  '3-ethoxy-3-oxoprop-1-en-1-yl',   'yne'),
    ('693-02-7',  '1-己炔',                  '1-hexyne',                      'C#CCCCC',                              '己-1-烯-1-基',                 'hex-1-en-1-yl',                  'yne'),
    ('766-97-2',  '4-乙炔基甲苯',            '4-ethynyltoluene',              'C#Cc1ccc(C)cc1',                       '2-(4-甲基苯基)乙烯基',         '2-(4-methylphenyl)ethenyl',      'yne'),
    ('1945-50-6', '2-乙炔基吡啶',            '2-ethynylpyridine',             'C#Cc1ccccn1',                          '2-(吡啶-2-基)乙烯基',          '2-(pyridin-2-yl)ethenyl',        'yne'),
    ('931-49-7',  '乙炔基环己烷',            'ethynylcyclohexane',            'C#CC1CCCCC1',                          '2-环己基乙烯基',               '2-cyclohexylethenyl',            'yne'),

    # ---------------------------------------------------------------- E. 卤代烃（碱性 SN2 亲核取代）
    ('74-88-4',   '碘甲烷',                  'iodomethane',                   'CI',                                   '甲基',                         'methyl',                         'halide'),
    ('74-96-4',   '溴乙烷',                  'bromoethane',                   'CCBr',                                 '乙基',                         'ethyl',                          'halide'),
    ('106-94-5',  '1-溴丙烷',                '1-bromopropane',                'CCCBr',                                '丙基',                         'propyl',                         'halide'),
    ('109-65-9',  '1-溴丁烷',                '1-bromobutane',                 'CCCCBr',                               '丁基',                         'butyl',                          'halide'),
    ('110-53-2',  '1-溴戊烷',                '1-bromopentane',                'CCCCCBr',                              '戊基',                         'pentyl',                         'halide'),
    ('100-44-7',  '氯化苄',                  'benzyl chloride',               'ClCc1ccccc1',                          '苄基',                         'benzyl',                         'halide'),
    ('104-82-5',  '4-甲基苄氯',              '4-methylbenzyl chloride',       'Cc1ccc(CCl)cc1',                       '4-甲基苄基',                   '4-methylbenzyl',                 'halide'),
    ('824-94-2',  '4-甲氧基苄氯',            '4-methoxybenzyl chloride',      'COc1ccc(CCl)cc1',                      '4-甲氧基苄基',                 '4-methoxybenzyl',                'halide'),
    ('104-83-6',  '4-氯苄氯',                '4-chlorobenzyl chloride',       'Clc1ccc(CCl)cc1',                      '4-氯苄基',                     '4-chlorobenzyl',                 'halide'),
    ('100-11-8',  '4-硝基苄溴',              '4-nitrobenzyl bromide',         'O=[N+]([O-])c1ccc(CBr)cc1',            '4-硝基苄基',                   '4-nitrobenzyl',                  'halide'),
    ('17201-43-3', '4-氰基苄溴',             '4-cyanobenzyl bromide',         'N#Cc1ccc(CBr)cc1',                     '4-氰基苄基',                   '4-cyanobenzyl',                  'halide'),
    ('70-11-1',   '2-溴苯乙酮',              '2-bromoacetophenone',           'O=C(CBr)c1ccccc1',                     '2-氧代-2-苯乙基',              '2-oxo-2-phenylethyl',            'halide'),
    ('105-36-2',  '溴乙酸乙酯',              'ethyl bromoacetate',            'CCOC(=O)CBr',                          '乙氧羰基甲基',                 'ethoxycarbonylmethyl',           'halide'),
    ('79-11-8',   '氯乙酸',                  'chloroacetic acid',             'OC(=O)CCl',                            '羧基甲基',                     'carboxymethyl',                  'halide'),
    ('590-05-6',  '溴乙腈',                  'bromoacetonitrile',             'N#CCBr',                               '氰基甲基',                     'cyanomethyl',                    'halide'),
    ('609-08-5',  '溴代丙二酸二乙酯',        'diethyl bromomalonate',         'CCOC(=O)C(Br)C(=O)OCC',                '双(乙氧羰基)甲基',             'bis(ethoxycarbonyl)methyl',      'halide'),
    ('540-51-2',  '2-溴乙醇',                '2-bromoethanol',                'OCCBr',                                '2-羟乙基',                     '2-hydroxyethyl',                 'halide'),
    ('139-72-0',  '3-溴丙酸',                '3-bromopropionic acid',         'OC(=O)CCBr',                           '2-羧乙基',                     '2-carboxyethyl',                 'halide'),
    ('7051-34-5', '溴甲基环丙烷',            'bromomethylcyclopropane',       'BrCC1CC1',                             '环丙基甲基',                   'cyclopropylmethyl',              'halide'),

    # ---------------------------------------------------------------- F. 环氧化物（S 进攻位阻较小的环氧碳，开环得羟基）
    ('75-56-9',   '环氧丙烷',                'propylene oxide',               'CC1CO1',                               '2-羟基丙基',                   '2-hydroxypropyl',                'epoxide'),
    ('106-89-8',  '环氧氯丙烷',              'epichlorohydrin',               'ClCC1CO1',                             '3-氯-2-羟基丙基',              '3-chloro-2-hydroxypropyl',       'epoxide'),
    ('3132-64-7', '环氧溴丙烷',              'epibromohydrin',                'BrCC1CO1',                             '3-溴-2-羟基丙基',              '3-bromo-2-hydroxypropyl',        'epoxide'),
    ('96-09-3',   '环氧苯乙烷',              'styrene oxide',                 'c1ccccc1C1CO1',                        '2-羟基-2-苯乙基',              '2-hydroxy-2-phenylethyl',        'epoxide'),
    ('2426-08-6', '丁基缩水甘油醚',          'butyl glycidyl ether',          'CCCCOCC1CO1',                          '3-丁氧基-2-羟基丙基',          '3-butoxy-2-hydroxypropyl',       'epoxide'),
    ('7665-72-7', '叔丁基缩水甘油醚',        'tert-butyl glycidyl ether',     'CC(C)(C)OCC1CO1',                      '3-叔丁氧基-2-羟基丙基',        '3-tert-butoxy-2-hydroxypropyl',  'epoxide'),
    ('122-60-1',  '苯基缩水甘油醚',          'phenyl glycidyl ether',         'c1ccccc1OCC1CO1',                      '3-苯氧基-2-羟基丙基',          '3-phenoxy-2-hydroxypropyl',      'epoxide'),

    # ---------------------------------------------------------------- G. 缺电子芳杂环（SNAr，脱 HCl）
    ('109-09-1',  '2-氯吡啶',                '2-chloropyridine',              'Clc1ccccn1',                           '吡啶-2-基',                    'pyridin-2-yl',                   'snar'),
    ('1722-12-9', '2-氯嘧啶',                '2-chloropyrimidine',            'Clc1ncccn1',                           '嘧啶-2-基',                    'pyrimidin-2-yl',                 'snar'),
    ('615-20-3',  '2-氯苯并噻唑',            '2-chlorobenzothiazole',         'Clc1nc2ccccc2s1',                      '苯并噻唑-2-基',                'benzothiazol-2-yl',              'snar'),
    ('4548-45-2', '2-氯-5-硝基吡啶',         '2-chloro-5-nitropyridine',      'O=[N+]([O-])c1ccc(Cl)nc1',             '5-硝基吡啶-2-基',              '5-nitropyridin-2-yl',            'snar'),
    ('612-62-4',  '2-氯喹啉',                '2-chloroquinoline',             'Clc1ccc2ccccc2n1',                     '喹啉-2-基',                    'quinolin-2-yl',                  'snar'),
    ('1193-21-1', '4,6-二氯嘧啶',            '4,6-dichloropyrimidine',        'Clc1cc(Cl)ncn1',                       '(6-氯嘧啶-4-基)',              '(6-chloropyrimidin-4-yl)',       'snar'),
    ('108-77-0',  '三聚氯氰',                'cyanuric chloride',             'Clc1nc(Cl)nc(Cl)n1',                   '(4,6-二氯-1,3,5-三嗪-2-基)',   '(4,6-dichloro-1,3,5-triazin-2-yl)', 'snar'),
    ('141-30-0',  '3,6-二氯哒嗪',            '3,6-dichloropyridazine',        'Clc1ccc(Cl)nn1',                       '(6-氯哒嗪-3-基)',              '(6-chloropyridazin-3-yl)',       'snar'),
]

ZH = '6-({S}硫基)-9H-嘌呤'
EN = '6-({S}sulfanyl)-9H-purine'
ZH_B = '6-[{S}硫基]-9H-嘌呤'
EN_B = '6-[{S}sulfanyl]-9H-purine'


def names(s_zh, s_en):
    """S 名内部含括号（多取代/环基）时外层改用方括号，避免 6-(2-(…)乙基硫基) 这种嵌套歧义。"""
    br = ('(' in s_zh) or (s_zh.startswith('(') and s_zh.endswith(')'))
    return ((ZH_B if br else ZH).format(S=s_zh),
            (EN_B if br else EN).format(S=s_en))

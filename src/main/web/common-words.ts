import { stem } from '../search/text';

/**
 * Words that say nothing about anyone by being in a search: everyday English, and what people type into search
 * engines about any subject. A word of the owner's that is missing here is only refused in a query until they use it
 * in their message, so when in doubt leave a word out: no names, places, trades, illnesses or beliefs.
 */
const WORDS = `
a about above across act action actual actually add added address advice after again against age ago agree ahead all
allow almost alone along already also alternative although always am among amount an and annual another answer any
anybody anyone anything anywhere app application apply approach april are area around article as ask at august author
availability available average avoid away back background bad base based basic be because become been before begin
behind being below benefit best better between beyond big bit black blue board body book both bottom box brand break
brief bring british broad build building built business but button buy by call called can cannot capital car card care
carry case cause center central centre certain chance change changelog channel character chart cheap cheapest check
choice choose city class clean clear click close closed cloud code cold collection color colour column com come common
community company compare compared comparison complete computer concise condition conditions connect consider contact
contain content context continue control convert cool copy core correct cost could count country course cover create
created creating credit cross current currently custom customer cut daily dark data database date day days deal
december decide decision deep default define definition delivery demand depend describe description design detail
detailed details develop development device did difference different difficult digital direct direction directly
discount discuss do document documentation does done double down download draft drive drop due during each earlier early
easily easy edit edition effect effective either electric else email end english enjoy enough enter entire entry equal
error especially etc even evening event events ever every everyone everything exact exactly example examples except
exchange exist expect expensive experience expert explain explanation extra face fact facts fail fair fall family
famous faq far fast faster favorite favourite feature features february feel few field figure file files fill final
finally find finding fine finish first fit fix fixed flat floor focus follow following food for force forecast form
format forum forward found free frequently friday friend from front full function further future game games general
generally get getting give given global go goes going gone good google got government great green ground group grow
growth guide guidelines had half hand handle happen happened happy hard has have having he head health hear heavy help
her here high higher highest him his history hold holiday home hope hot hour hours house how however http https human
idea identify if image images impact important improve in include included includes including increase index individual
industry info information inside install installation instead instruction instructions interest interesting
international internet into introduction is issue issues it item items its itself january job join july june just keep
key keyboard kind know known language large larger largest last late later latest launch law lead leading learn
learning least leave left length less let letter level life light like likely limit limits line link list listed little
live living load local location log long longer look looking lose loss lot low lower lowest machine made main major make
making manage management manual many map march mark market match material matter max maximum may maybe me mean meaning
means measure media meet member mention menu message method middle might million min mind minimum minute minutes miss
missing mode model models modern monday money month monthly months more morning most mostly move movie much multiple
music must my name national natural near nearby nearly need needed never new newest news next night no non none nor
normal not note notes nothing notice november now number numbers object october of off offer office official often old
older oldest on once one online only open opening operating opinion option options or order org original other others
our out outside over overview own page pages paper part particular party pass past pay people per percent perfect
performance perhaps period person personal phone photo picture piece place plain plan plans play please plus point
points policy poor popular population position possible post power practice prefer preferred present president press
pretty prevent previous price prices pricing print private probably problem problems process product products
professional profile program programme project projects proper protect provide provides public publish published
purchase purpose put quality question questions quick quickly quiet quite radio range rank ranking rate rates rather
rating ratio reach read reading ready real really reason reasons recent recently recipe recipes recommend
recommendation recommended record red reduce reference regular related release released releases remain remember remote
remove repair repeat replace reply report reports request require required requirements research resource resources
response rest result results return review reviews right rise risk road role room rule rules run running safe safety
said sale sales same sample saturday save saved say says scale schedule school science score screen search season second
section secure security see seem select sell send sense sentence separate september series serious server service
services session set setting settings setup several shape share she ship shop short should show side sign signal
similar simple simply since single site situation size slow small smart so social software sold solution solve some
someone something sometimes soon sort sound source sources south space speak special specific specification specs speed
spend split sport sports spring square stable staff stage standard standings star start started starting state
statement states statistics stats status stay step steps still stock stop storage store story strategy street strong
structure study style subject such suggest suggestion suitable summary summer sunday support supported sure surface
switch system systems table take taken talk target task team tech technical technology tell temperature term terms test
testing text than thank thanks that the their them then there these they thing things think third this those though
thought through thursday ticket tickets time times timetable tip tips title to today together tomorrow tone tonight too
tool tools top topic total touch tour toward towards town track trade traffic train training transfer transport travel
trend trends trip true try tuesday turn tutorial tv two type types typical uk under understand unit united units
university until up update updated updates upgrade upon us usage use used useful user users using usual usually value
values various version versions very via video videos view visit voice vs wait walk want warm warning was watch water way
ways we weather web website websites wednesday week weekend weekly weeks weight welcome well were west what whatever
when where whether which while white who whole why wide width will win window winner winning winter with within without
won word words work workaround working works world worldwide worse worst worth would write writing written wrong year
yearly years yes yesterday yet you young your`;

const COMMON = new Set(WORDS.trim().split(/\s+/).map(stem));

/** The same in Chinese and Japanese, which the search terms people add ("latest", "price") are most often written in. */
const COMMON_UNSPACED = new Set(
  `今天 明天 昨天 现在 現在 最新 最近 今年 去年 明年 什么 什麼 怎么 怎麼 如何 为什么 哪里 多少 天气 天氣 天気 新闻 新聞 价格 價格 値段
   時間 时间 日期 日程 开放 開放 方法 教程 推荐 推薦 比较 比較 官网 官方 公式 网站 網站 版本 更新 发布 發布 下载 下載 问题 問題 信息 情報
   意思 意味 历史 歴史 歷史 人口 排名 结果 結果 营业 営業 今日 明日 昨日 予報 预报 預報 おすすめ 使い方 とは です ます する した して いる ある
   から まで より この その こと もの ため`
    .trim()
    .split(/\s+/),
);

/** `word` as `wordsOf` gives it. */
export function isCommon(word: string): boolean {
  return COMMON.has(stem(word)) || COMMON_UNSPACED.has(word);
}

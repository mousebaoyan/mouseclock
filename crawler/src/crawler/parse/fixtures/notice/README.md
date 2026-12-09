# 通知页结构样例

2026-11-09 和 2026-11-26 通过 `Fetcher`（要浏览器的网站用抓取节点的浏览器设置）各读一页通知，只照抄正文和附件附近的结构。正文、标题、文件名、链接和图片地址全部换成自编的内容；没有通知原文、附件或学生信息。

| 样例 | 系统及结构依据 | 结构来源 |
| --- | --- | --- |
| `vsb.html` | Visual SiteBuilder（博达）：正文在 `v_news_content`；附件既有正文里带文件类型图标的链接，也有正文后 `ul` 里「附件【…】已下载 N 次」的列表，地址都是 `download.jsp?urltype=news.DownloadAttachUrl`；有的名称写成【附件2.xlsx】 | [北邮人工智能学院](https://ai.bupt.edu.cn/tzgg.htm)、[厦大信息学院](https://informatics.xmu.edu.cn/zsxx.htm)、[西电人工智能学院](https://sai.xidian.edu.cn/tzgg.htm) |
| `webplus.html` | WebPlus：正文在 `wp_articlecontent`；嵌入的 PDF 播放器只有 `pdfsrc` 和 `sudyfile-attr` 里的标题，正文为空；另一种是带 `sudy-attachment-icon` 的链接 | [东南大学电子学院](https://electronic.seu.edu.cn/11484/list.htm)、[东南大学研究生院](https://yzb.seu.edu.cn/6676/list.htm) |
| `trs.html` | TRS：正文在 `TRS_UEDITOR`，附件是 `insertfileTag` 里带 `download` 的链接；正文后的 `wrap-appendix` 附件区在 HTML 里是空的，附件的地址和名称写在页面脚本的 `appLinkStr`、`appDescStr` 里，由脚本填进去 | [自动化所](http://ia.cas.cn/yjsjy/zs/sszs/)、[信工所](http://iie.cas.cn/xsjy/zsxx/sszs/) |
| `gpower.html` | GPower：`gp-article` 里有标题、日期和 `gp-content` 正文 | [北科人工智能学院](https://ai.ustb.edu.cn/xwgg/tzgg/) |
| `gpower-article.html` | GPower 的另一种：正文直接在 `gp-article`，附件链接带 `download` | [北科自动化学院](https://saee.ustb.edu.cn/tzgg/index.htm) |
| `ustb-graduate.html` | 正文只标成 `wrapArticle` 里的 `article`，附件在正文后的 `Annex` | [北科研究生院](https://yzxc.ustb.edu.cn/xlytm/hdap/index.htm) |
| `ucas.html` | 国科大研招网的文章页：正文在 `b-abody`，外面的 `b-pagecontent` 还有发布单位和日期 | [国科大硕士招生](https://admission.ucas.ac.cn/showarticle/newslist/1beb211c-ea0d-4c97-b5ce-61efa7addfcd) |
| `ucas-unit.html` | 国科大研招网的招生单位页：没有 `b-abody`，正文是整个 `b-pagecontent` | [计算所硕士招生](https://www.ict.ac.cn/yjsjy/zsxx/sszs/)链到的招生目录 |
| `abody.html` | 国科大前沿交叉科学学院：正文在 `abody` | [国科大前沿交叉科学学院](https://sais.ucas.ac.cn/index.php/zh/xwgs/tgzs) |
| `wechat.html` | 公众号文章：正文在 `rich_media_content`（`js_content`），标题和公众号名在正文外；图片懒加载，`src` 是 `data:` 占位图，地址在 `data-src`，带 `#imgIndex=` 片段 | 2026-11-17 用浏览器打开北科计算机与通信工程学院通知列表链到的一篇公众号文章 |
| `drupal.html` | Drupal 10：通知是全文展示的节点 `node--view-mode-full`，正文是其中的 `field-body`；页面上的横幅、学院简介这些区块也有 `field-body`，在节点外面 | [中山大学智能工程学院](https://ise.sysu.edu.cn/)、[计算机学院](https://cse.sysu.edu.cn/)等 7 个网站 |
| `gpower-page-article.html` | GPower 的另几种主题：正文只标成紧挨在 `pageArticle`、`page_article` 或 `gp-container` 里的 `article`，标题、日期和「审核」这些在它外面；北科研究生院（`ustb-graduate.html`）是紧挨在 `wrapArticle` 里的，先认它 | [北理工计算机学院](https://cs.bit.edu.cn/tzgg/)、[北交计算机学院](http://cs.bjtu.edu.cn/)、[北医基础医学院](https://sbms.bjmu.edu.cn/tzgg/) |
| `trs-editor.html` | TRS 的老编辑器：正文在 `TRS_Editor`，有的套在表格里；编辑器的标记在别的规则都不中时才试，免得在别的系统的正文里只取到编辑器那一段 | [武汉理工信息学院](http://wutinfo.whut.edu.cn/)、[天大研招网](https://yzb.tju.edu.cn/) |
| `tinymce.html` | TinyMCE 编辑出的正文 `mce-content-body` | [上交研招网](https://yzb.sjtu.edu.cn/) |
| `sustech.html` | 南科大各院系的网站：`detail-sticky-left-content` 里是标题、日期，正文是紧挨着的 `news-info` | [南科大计算机系](https://cse.sustech.edu.cn/notices/)、[电子系](https://eee.sustech.edu.cn/) |
| `newsinfo.html` | 正文是 `newsInfo` 里紧挨着的 `newsInfoCon` | [上交人工智能学院](https://soai.sjtu.edu.cn/) |
| `article-content.html` | 正文是 `boxcontent` 里紧挨着的 `article-content` | [北师大研招网](https://yz.bnu.edu.cn/) |
| `embedded-file.html` | 正文在 `view-cnt`，外面是没有标记的 div，所以这个类名在别的规则都不中时才试；正文只有一个 `iframe` 嵌着通知的 PDF，附件名取文件名 | [复旦信息学院](https://fit.fudan.edu.cn/) |
| `vsb-id.html` | 博达的另一种：正文只标了 `id="vsb_content"`，没有 `v_news_content`；有的网站 `id` 带编号，如 `vsb_content_4`、`vsb_content_500` | [西交研招网](https://yz.xjtu.edu.cn/)、[西交网安学院](https://cybersec.xjtu.edu.cn/) |
| `blog.html` | Bootstrap 博客主题：正文是 `blog-single-inner` 里紧挨着的 `blog-inner-text`，要用浏览器打开 | [兰大研招网](https://yz.lzu.edu.cn/) |

只有一个网站这样写的正文（`notice.py` 的 `_SITE_BODIES`、`_SITE_NESTED_BODIES`）在各系统的模板之后才试，2026-11-30 照这些网站的通知页补上，不另存样例。`col-md-9`、`w100`、`main` 这类排版用的类名别的网站也用在导航外面，所以一直往上认到这个网站特有的那层，每层都紧挨在上一层里：

| 标记 | 网站 |
| --- | --- |
| `gpCmsArticle00` | [人大高瓴人工智能学院](http://ai.ruc.edu.cn/) |
| `article_cont_detail`（外面的 `article_cont` 还有标题和上一条、下一条）| [北大城市与环境学院](https://ues.pku.edu.cn/) |
| `article_cont` | [北大第六医院](https://pkuh6.cn/) |
| `NDetail` | [上交网络空间安全学院](https://infosec.sjtu.edu.cn/) |
| `tj-intro`（含标题和日期）| [北师大人工智能学院](https://ai.bnu.edu.cn/) |
| `mainright` 里的 `cont` | [中大电子与通信工程学院](https://sece.sysu.edu.cn/) |
| `contentmain` › `row` › `col-md-9` › `cont`（含标题）| [中大集成电路学院](https://sic.sysu.edu.cn/) |
| `content-one` 里的 `content-box` | [川大研招网](https://yz.scu.edu.cn/) |
| `detailBox` 里的 `detailCon` | [北医医学技术研究院](https://imt.bjmu.edu.cn/) |
| `newShow` 里的 `content` | [北大人民医院](https://www.pkuph.cn/) |
| `xw-cont` 里的 `txt` | [上交计算机学院](https://www.cs.sjtu.edu.cn/) |
| `xw-cont` › `l` › `txt` | [上交电气工程学院](https://see.sjtu.edu.cn/zsgz_tzgg.html) |
| `rmain` 里的 `article`（含标题和上一篇、下一篇，正文 `#news` 没有类名）| [兰大信息科学与工程学院](https://xxxy.lzu.edu.cn/) |
| `process-content` 里的 `card` | [清华研招报名的招生目录](https://yzbm.tsinghua.edu.cn/) |
| `list-page` › `w` › `w100` › `content`（含标题；附件链接在 `content-main` 外面）| [重大研招网](https://yz.cqu.edu.cn/) |
| `main_bg` › `main` › `content`，正文是 PDF.js 查看器嵌的 PDF | [南大软件学院](https://software.nju.edu.cn/) |

导航、页脚、侧栏的「常用下载」和二维码图片这些正文以外的链接，`vsb.html` 里留了几个，测试它们不被当成附件。下载、跳转、验证码页和失败的情况在 `crawl/notice_test.py` 里用自编的页面和现生成的附件测，不访问外网。

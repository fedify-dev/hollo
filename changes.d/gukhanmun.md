---
priority: -60
links:
  '#719': https://github.com/fedify-dev/hollo/pull/719
---
 -  Replaced the undocumented `SEONBI_URL` integration with the embedded
    [Gukhanmun] Node-API binding.  Set `GUKHANMUN` to a comma-separated list of
    locale patterns, such as `ko,ko-*`, to add hangul readings to hanja in
    matching local posts.  Patterns can contain `*` wildcards.  Posts with a
    `KP` region subtag use the North Korean conversion preset.  Select
    dictionaries in priority order with `GUKHANMUN_DICTS`; the default is
    `loanwords,opendict:general,opendict:dialect,stdict`.  `opendict` includes
    all categories; put `opendict:north-korean` first in the list for North
    Korean dictionary readings.  Seonbi's broader punctuation transformations
    are no longer applied.
 -  Added post-specific hanja readings for posts that match `GUKHANMUN`.
    Put `~[宮崎駿]: 미야자키 하야오` or `【宮崎駿】: 미야자키 하야오` on
    its own line after a blank line to use the reading throughout the post.
    Hollo keeps the definition in the editable source and hides it in the
    rendered post.  [[#719]]

[Gukhanmun]: https://gukhanmun.org/

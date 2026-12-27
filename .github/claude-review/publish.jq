# The structured result of the reviewer as one pull request review. $inline: the findings on their lines, else in the text.
def name: {blocking: "Bloquant", important: "Important", minor: "Mineur"}[.severity];
def text: "**\(name) : \(.title)**\n\n\(.problem)\n\n**Preuve.** \(.proof)\n\n**Correctif.** \(.fix)";
def list($title): if . == [] then empty else "\($title)\n\n" + (map("- " + .) | join("\n")) end;
def link($sha): "`\($sha[0:7])`";
{
  commit_id: $head,
  event: "COMMENT",
  body: ([
    "<!-- claude-review -->",
    "**Revue** de \(link($from)) à \(link($head)), \(if $from == $base then "toute la PR" else "ce qui a changé depuis la dernière revue" end).",
    .summary,
    (if .findings == [] and .others == [] then "Rien à corriger." else empty end),
    (if $inline then empty else .findings[] | "`\(.path):\(.line)`\n\n\(text)" end),
    (.others | list("**Aussi, moins grave**")),
    (.questions | list("**Questions**")),
    (if .checked == [] then empty else "<details><summary>Vérifié, sans défaut (\(.checked | length))</summary>\n\n\(.checked | map("- " + .) | join("\n"))\n\n</details>" end),
    (if .notReviewed == "" then empty else "**Pas relu :** \(.notReviewed)" end)
  ] | join("\n\n")),
  comments: (if $inline then [.findings[] | {path, line, side: "RIGHT", body: text}] else [] end)
}

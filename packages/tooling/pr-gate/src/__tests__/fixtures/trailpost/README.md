# Trailpost rendered comparison exercise

Synthetic incident reproduction, authored for issue1552. No customer artwork,
personal paths, ticket captures, session IDs or historical verdicts are copied.
`capture.mjs` retains actual headless Chrome full-page renders at1440x900 and390x844.
It is a maintenance script; automated feature tests never launch processes.

Open approved and faulty images independently for each platform. Record findings:

| Attribute | Approved/corrected | Theme-compliant faulty card |
| --- | --- | --- |
| Shell | Branded navigation header | Missing |
| Artwork | Mountain landscape, trail and rider | Missing |
| Hierarchy | Separate intro and scene-card title | Intro removed |
| Geometry | Desktop split, stacked phone | One text card |
| Copy | Specific delivery narrative | Generic delivery title |
| Actions | Start adventure, How to play | Start only |

The faulty version deliberately retains palette, button tokens and rounded card
treatment. A theme pass cannot certify composition. The corrected render restores
the composition. This exercise uses synthetic local HTML, not the consumer app;
it does not prove production/native behavior. The CLI tests script reviewer
findings against these meaningful artifacts and enforce required pairs/identity;
they do not claim metadata or image hashes can judge pixels or human approval.

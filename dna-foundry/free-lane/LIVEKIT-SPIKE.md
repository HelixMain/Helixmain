# LiveKit spike

Status: spec and local eval only. No account, no project, no token request, and no spend.

## What would be checked later

| Piece | Rule |
| --- | --- |
| Signup | Not part of this spike |
| Cloud URL | Not called |
| API key | Not read and not required |
| Spend | 0 |
| Room | A name only, no join |
| Language | en-US, same lock as the free lane |

## Eval

`livekit_eval.py` accepts a config and refuses anything that would sign up, call LiveKit Cloud, or carry an API key. The passing config is local and empty of credentials. The test does not import a LiveKit package and does not open a socket.

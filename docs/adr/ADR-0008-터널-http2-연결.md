# ADR-0008: 터널을 TCP(http2)로 연결

- 상태: 채택
- 날짜: 2026-12-18

## 배경
2026-11-29 대회 때 방송용 프로그램에서 터널이 끊기는 문제가 있었다 (ADR-0002에서 자동 재연결로 대응). 원인은 그때 확인하지 못했다.

2026-12-18 같은 송출 PC에서 증강 대회 프로그램(tekken_AR)을 시험하다가 cloudflared가 다음 오류를 내며 끊기는 것을 봤다.

```
Serve tunnel error error="datagram manager error: write udp [::]:…->198.41.192.37:7844: wsasendto:
An operation on a socket could not be performed because the system lacked sufficient buffer space"
```

cloudflared는 기본으로 QUIC(UDP)으로 Cloudflare에 연결하는데, 일부 Windows PC · 네트워크에서 UDP 전송이 버퍼 부족(WSAENOBUFS)으로 실패한다. 밴픽 대회 때의 끊김도 같은 PC · 같은 원인이었을 가능성이 높다.

## 결정
- cloudflared를 `--protocol http2`(TCP)로 실행한다. 임시 주소(quick) · 고정 주소(named), 방송용 · 비방송용 모두 (공용 `runtime.js`).
- `.env`의 `TUNNEL_PROTOCOL`(quic · http2 · auto)로 바꿀 수 있다. 비워 두면 http2.
- 증강 대회 프로그램(tekken8-augment-tools)도 같은 방식으로 바꿨다 (그쪽 ADR 0018).

## 결과
- UDP 버퍼 문제로 끊기지 않는다. http2는 QUIC보다 연결이 조금 느릴 수 있지만 밴 화면 정도의 통신에는 차이가 없다.
- 무료 임시 주소의 가동 보장 없음(ADR-0002)은 그대로라, 정기 대회는 고정 주소(ADR-0003)를 권장한다.

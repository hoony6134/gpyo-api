# 기여 안내

지표에 관심을 가져 주셔서 고맙습니다. 지표가 어떻게 동작하는지는 [설계 문서](https://github.com/hoony6134/gpyo-docs)와 서비스의 오픈소스 안내 화면(`/open-source`)에 있습니다.

## 이슈

고칠 점이나 제안은 이 저장소의 이슈에 남겨 주세요. 어느 저장소의 일인지 모르겠으면 [gpyo-docs](https://github.com/hoony6134/gpyo-docs/issues)에 남기시면 됩니다.

보안 취약점은 이슈로 올리지 말고 [SECURITY.md](SECURITY.md)의 방법으로 알려 주세요.

## 풀 리퀘스트

1. 저장소를 포크해 `main`에서 가지를 만듭니다.
2. 바꾼 동작에는 시험을 함께 넣습니다.
3. 올리기 전에 아래 검사를 돌립니다. 준비 방법은 [README](README.md)에 있습니다.

```bash
npm run build && npm run typecheck && npm run lint && npm test
```

4. 풀 리퀘스트에는 무엇을 왜 바꿨는지, 어떻게 확인했는지 적어 주세요.

## 커밋 메시지

[Conventional Commits](https://www.conventionalcommits.org) 형식의 영어 소문자로 씁니다.

```
fix(vote): reject a ballot with a reused token
```

## 라이선스

보내 주신 기여는 이 저장소의 [라이선스](LICENSE)로 공개됩니다.

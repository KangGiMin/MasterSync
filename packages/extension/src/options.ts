import { bridgeSecretSchema } from 'shared/browser-bridge';

const form = document.querySelector<HTMLFormElement>('#settings')!;
const token = document.querySelector<HTMLInputElement>('#token')!;
const status = document.querySelector<HTMLElement>('#status')!;

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const result = bridgeSecretSchema.safeParse(token.value.trim());
  if (!result.success) {
    status.textContent = '에이전트에서 생성한 43자 토큰을 입력하세요.';
    return;
  }
  try {
    await chrome.storage.local.set({ bridgeToken: result.data });
    token.value = '';
    status.textContent = '토큰을 저장했습니다.';
  } catch {
    status.textContent = '토큰을 저장하지 못했습니다.';
  }
});

document.querySelector('#disconnect')!.addEventListener('click', async () => {
  try {
    await chrome.storage.local.remove('bridgeToken');
    token.value = '';
    status.textContent = '토큰을 삭제하고 연결을 해제했습니다.';
  } catch {
    status.textContent = '토큰을 삭제하지 못했습니다.';
  }
});

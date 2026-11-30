# 이 서버 창에서만 "빠른 편집 모드"를 끕니다 (창 안을 클릭해도 서버가 멈추지 않게).
# PC 전체 설정은 바꾸지 않으며, 창을 닫으면 원래대로 돌아갑니다.
$sig = @'
[DllImport("kernel32.dll")] public static extern IntPtr GetStdHandle(int h);
[DllImport("kernel32.dll")] public static extern bool GetConsoleMode(IntPtr h, out uint m);
[DllImport("kernel32.dll")] public static extern bool SetConsoleMode(IntPtr h, uint m);
'@
try {
  $k = Add-Type -MemberDefinition $sig -Name ConsoleMode -Namespace BanPick -PassThru
  $h = $k::GetStdHandle(-10)
  $m = [uint32]0
  if ($k::GetConsoleMode($h, [ref]$m)) {
    # 0x40 = 빠른 편집 끄기, 0x80 = 확장 플래그 사용
    $new = ([uint32]$m -band [uint32]4294967231) -bor [uint32]128
    [void]$k::SetConsoleMode($h, $new)
  }
} catch {}

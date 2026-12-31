#!/usr/bin/env bash
# installs the app on an Android emulator: it must start, show its welcome screen, take a shared text and survive "back"
set -euo pipefail
APK=$1; PKG=io.github.hyeandev.wavenote; SDK=$ANDROID_HOME
export PATH="$SDK/cmdline-tools/latest/bin:$SDK/platform-tools:$SDK/emulator:$PATH"
export ANDROID_AVD_HOME="$HOME/.android/avd"; mkdir -p "$ANDROID_AVD_HOME"
sudo chmod 666 /dev/kvm
IMG='system-images;android-35;google_apis;x86_64'
(yes || true) | sdkmanager --install emulator "$IMG" | tail -3
echo no | avdmanager create avd -n wave -k "$IMG" --force >/dev/null
emulator -avd wave -no-window -no-audio -no-boot-anim -no-snapshot -gpu swiftshader_indirect -memory 3072 >emulator.log 2>&1 &
EMU=$!
for i in $(seq 120); do
  [ "$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ] && break
  if ! kill -0 $EMU 2>/dev/null || [ "$i" = 120 ]; then echo "::error::emulator did not start"; tail -30 emulator.log; exit 1; fi
  sleep 2
done
adb install -r "$APK"
look() { # look <text>: wait until it is on screen
  for _ in $(seq 40); do
    adb shell uiautomator dump /sdcard/u.xml >/dev/null 2>&1 && adb exec-out cat /sdcard/u.xml | grep -q "$1" && return 0
    sleep 2
  done
  echo "::error::not on screen: $1"; adb exec-out screencap -p > smoke-failed.png; adb logcat -d | grep -E "AndroidRuntime|Capacitor|chromium" | tail -40; return 1
}
adb shell am start -W -n $PKG/.MainActivity
look '볼트 고르기'; adb exec-out screencap -p > smoke-start.png
adb shell am start -W -a android.intent.action.SEND -t text/plain --es android.intent.extra.TEXT hello -n $PKG/.MainActivity
look '볼트 고르기'
adb shell input keyevent BACK; sleep 3
if adb shell dumpsys activity activities | grep -E 'topResumedActivity' | grep -q $PKG; then echo "::error::back did not leave the first screen"; exit 1; fi
adb shell pidof $PKG >/dev/null || { echo "::error::the app stopped"; exit 1; }
adb shell am start -W -n $PKG/.MainActivity; look '볼트 고르기'
if adb logcat -d | grep -A5 'FATAL EXCEPTION' | grep -q $PKG; then echo "::error::crash"; adb logcat -d | grep -A30 'FATAL EXCEPTION'; exit 1; fi
adb logcat -d | grep -iE 'chromium.*(error|uncaught)' | tail -5 || true
echo "::notice title=emulator::started, shared text, back and reopen all fine (WebView $(adb shell dumpsys webviewupdate | grep -m1 -oE '[0-9]+\.[0-9.]+' || true))"

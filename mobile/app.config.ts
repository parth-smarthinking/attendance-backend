import type { ConfigContext, ExpoConfig } from 'expo/config';

export default function config({ config }: ConfigContext): ExpoConfig {
  const googleServicesFile = process.env.ATTENDANCE_ANDROID_GOOGLE_SERVICES;
  const projectId = process.env.EXPO_PUBLIC_EAS_PROJECT_ID;
  return {
    ...config, name: 'Attendance', slug: 'attendance', version: '1.0.0', orientation: 'portrait', scheme: 'attendance',
    icon: './assets/icon.png',
    ios: { bundleIdentifier: process.env.ATTENDANCE_IOS_BUNDLE_ID || 'com.attendance.mobile', supportsTablet: true,
      infoPlist: { NSFaceIDUsageDescription: 'Unlock your attendance session with Face ID.' } },
    android: { ...(googleServicesFile && { googleServicesFile }), package: process.env.ATTENDANCE_ANDROID_PACKAGE || 'com.attendance.mobile', blockedPermissions: ['android.permission.RECORD_AUDIO', 'android.permission.ACCESS_BACKGROUND_LOCATION'] },
    plugins: [
      ['expo-build-properties', { android: { minSdkVersion: 26 }, ios: { deploymentTarget: '15.1' } }],
      ['expo-location', { locationWhenInUsePermission: 'Check whether you are at your assigned site when marking attendance.' }],
      ['expo-camera', { cameraPermission: 'Take a selfie when checking in or out.', microphonePermission: false, recordAudioAndroid: false, barcodeScannerEnabled: false }],
      'expo-secure-store', 'expo-notifications', 'expo-dev-client',
    ],
    ...(projectId && { extra: { eas: { projectId } }, updates: { url: 'https://u.expo.dev/' + projectId }, runtimeVersion: { policy: 'appVersion' as const } }),
  };
}

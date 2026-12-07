Pod::Spec.new do |s|
  s.name = 'AttendanceLocation'
  s.version = '1.0.0'
  s.summary = 'Identifies simulated Core Location fixes for attendance'
  s.description = 'Returns a foreground location fix and its simulation signal from the same CLLocation.'
  s.license = { :type => 'Proprietary' }
  s.author = 'Attendance'
  s.homepage = 'https://example.com/attendance'
  s.platforms = { :ios => '15.1' }
  s.source = { :git => '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '**/*.{h,m,mm,swift}'
end

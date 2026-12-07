import CoreLocation
import ExpoModulesCore

public final class AttendanceLocationModule: Module {
  private var request: AttendanceLocationRequest?

  public func definition() -> ModuleDefinition {
    Name("AttendanceLocation")

    AsyncFunction("getCurrentFix") { (promise: Promise) in
      guard self.request == nil else {
        promise.reject("LOCATION_BUSY", "A location request is already in progress.")
        return
      }
      let next = AttendanceLocationRequest(promise: promise) { [weak self] in self?.request = nil }
      self.request = next
      next.start()
    }.runOnQueue(.main)
  }
}

private final class AttendanceLocationRequest: NSObject, CLLocationManagerDelegate {
  private let manager = CLLocationManager()
  private let promise: Promise
  private let finished: () -> Void
  private var resolved = false
  private var timeout: DispatchWorkItem?

  init(promise: Promise, finished: @escaping () -> Void) {
    self.promise = promise
    self.finished = finished
    super.init()
    manager.delegate = self
    manager.desiredAccuracy = kCLLocationAccuracyBest
  }

  func start() {
    let work = DispatchWorkItem { [weak self] in
      self?.fail("LOCATION_TIMEOUT", "A fresh GPS fix could not be obtained.")
    }
    timeout = work
    DispatchQueue.main.asyncAfter(deadline: .now() + 12, execute: work)
    manager.requestLocation()
  }

  func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
    guard !resolved, let location = locations.last, location.horizontalAccuracy >= 0 else {
      fail("LOCATION_UNAVAILABLE", "No usable GPS accuracy was reported.")
      return
    }
    resolved = true
    timeout?.cancel()
    let response: [String: Any] = [
      "latitude": location.coordinate.latitude,
      "longitude": location.coordinate.longitude,
      "accuracy": location.horizontalAccuracy,
      "altitude": location.altitude,
      "timestamp": location.timestamp.timeIntervalSince1970 * 1000,
      "mocked": location.sourceInformation?.isSimulatedBySoftware ?? false
    ]
    promise.resolve(response)
    finished()
  }

  func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
    fail("LOCATION_UNAVAILABLE", error.localizedDescription)
  }

  private func fail(_ code: String, _ message: String) {
    guard !resolved else { return }
    resolved = true
    timeout?.cancel()
    promise.reject(code, message)
    finished()
  }
}

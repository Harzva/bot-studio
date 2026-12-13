#import <AppKit/NSAccessibilityConstants.h>
#import "FixtureBridge.h"
// Read the actual public SDK constant. This SDK does not expose its expected
// Swift static member, so avoid replacing it with a guessed raw string.
NSString *FixtureMarkedRangeAttribute(void) { return NSAccessibilityTextInputMarkedRangeAttribute; }

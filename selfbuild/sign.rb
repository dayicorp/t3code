# Sets manual code signing on the prebuilt Xcode project, one provisioning profile per target.
# Usage: ruby sign.rb <path/to/T3.xcodeproj> <team-id>
Encoding.default_external = Encoding::UTF_8
Encoding.default_internal = Encoding::UTF_8
require "xcodeproj"

project_path, team_id = ARGV
abort "usage: sign.rb <xcodeproj> <team-id>" unless project_path && team_id

PROFILES = {
  "T3" => "T3 Self Dev",
  "ExpoWidgetsTarget" => "T3 Self Widgets Dev",
  "expo-sharing-extension" => "T3 Self Sharing Dev",
}.freeze

project = Xcodeproj::Project.open(project_path)
attributes = project.root_object.attributes["TargetAttributes"] ||= {}
seen = []

project.targets.each do |target|
  profile = PROFILES[target.name]
  next unless profile

  seen << target.name
  (attributes[target.uuid] ||= {})["ProvisioningStyle"] = "Manual"
  target.build_configurations.each do |config|
    settings = config.build_settings
    settings["CODE_SIGN_STYLE"] = "Manual"
    settings["DEVELOPMENT_TEAM"] = team_id
    settings["CODE_SIGN_IDENTITY"] = "Apple Development"
    settings["CODE_SIGN_IDENTITY[sdk=iphoneos*]"] = "Apple Development"
    settings["PROVISIONING_PROFILE_SPECIFIER"] = profile
  end
end

missing = PROFILES.keys - seen
abort "targets not found: #{missing.join(', ')}" unless missing.empty?
project.save
puts "manual signing set for #{seen.join(', ')}"

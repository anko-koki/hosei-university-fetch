import Foundation
import Security

struct Credential: Decodable {
    let service: String
    let username: String
    let password: String
}

let input = FileHandle.standardInput.readDataToEndOfFile()
guard let c = try? JSONDecoder().decode(Credential.self, from: input) else { exit(1) }
let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                            kSecAttrService as String: c.service]
let values: [String: Any] = [kSecAttrAccount as String: c.username,
                             kSecValueData as String: Data(c.password.utf8)]
var status = SecItemUpdate(query as CFDictionary, values as CFDictionary)
if status == errSecItemNotFound {
    status = SecItemAdd(query.merging(values) { _, new in new } as CFDictionary, nil)
}
exit(status == errSecSuccess ? 0 : 1)

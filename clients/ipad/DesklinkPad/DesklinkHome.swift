import SwiftUI

struct DesklinkPalette {
    let dark: Bool
    var background: Color { dark ? Color(red: 11/255, green: 15/255, blue: 23/255) : Color(red: 245/255, green: 247/255, blue: 251/255) }
    var card: Color { dark ? Color(red: 19/255, green: 28/255, blue: 40/255) : .white }
    var surface: Color { dark ? Color(red: 28/255, green: 38/255, blue: 52/255) : Color(red: 232/255, green: 239/255, blue: 248/255) }
    var line: Color { dark ? Color(red: 40/255, green: 51/255, blue: 67/255) : Color(red: 213/255, green: 223/255, blue: 238/255) }
    var muted: Color { dark ? Color(red: 148/255, green: 163/255, blue: 184/255) : Color(red: 82/255, green: 99/255, blue: 122/255) }
    var blue: Color { Color(red: 59/255, green: 130/255, blue: 246/255) }
    var green: Color { dark ? Color(red: 34/255, green: 197/255, blue: 94/255) : Color(red: 19/255, green: 130/255, blue: 65/255) }
}

struct DesklinkMark: View {
    var body: some View {
        Image(systemName: "display")
            .font(.system(size: 19, weight: .medium))
            .foregroundStyle(.white)
            .frame(width: 38, height: 38)
            .background(Color(red: 38/255, green: 121/255, blue: 237/255), in: RoundedRectangle(cornerRadius: 11))
            .accessibilityHidden(true)
    }
}

private struct DesklinkPrimaryButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.callout.weight(.semibold))
            .foregroundStyle(.white)
            .padding(.horizontal, 16)
            .frame(minHeight: 48)
            .background(Color(red: 30/255, green: 98/255, blue: 216/255), in: RoundedRectangle(cornerRadius: 8))
            .opacity(enabled ? configuration.isPressed ? 0.82 : 1 : 0.45)
            .animation(.easeOut(duration: 0.14), value: configuration.isPressed)
    }
}

struct DesklinkHome: View {
    private enum Page: String, CaseIterable, Identifiable {
        case devices = "내 컴퓨터", favorites = "즐겨찾기", settings = "설정"
        var id: String { rawValue }
        var icon: String {
            switch self {
            case .devices: return "display"
            case .favorites: return "star"
            case .settings: return "gearshape"
            }
        }
    }
    @ObservedObject var directory: DesklinkDirectory
    @Binding var theme: String
    @Binding var target: RemoteTarget?
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.horizontalSizeClass) private var widthClass
    @State private var page = Page.devices
    @State private var search = ""
    @State private var online = false
    @State private var direct = false
    @State private var address = ""
    @State private var invite = ""
    @State private var invalidAddress = false
    private var palette: DesklinkPalette { DesklinkPalette(dark: colorScheme == .dark) }

    var body: some View {
        HStack(spacing: 0) {
            if widthClass == .regular {
                VStack(alignment: .leading, spacing: 12) {
                    HStack(spacing: 10) { DesklinkMark(); Text("Desklink").font(.title2.weight(.bold)) }
                        .padding(.bottom, 16)
                        .padding(.leading, 8)
                    ForEach(Page.allCases) { destination in
                        Button {
                            page = destination
                        } label: {
                            Label(destination.rawValue, systemImage: destination.icon)
                                .font(.callout.weight(.semibold))
                                .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
                                .padding(.horizontal, 10)
                                .background(page == destination ? palette.blue.opacity(0.22) : .clear,
                                            in: RoundedRectangle(cornerRadius: 8))
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(page == destination ? .isSelected : [])
                    }
                    Spacer()
                }
                .padding(16)
                .frame(width: 195)
                .background(palette.card)
                Divider()
            }
            VStack(spacing: 0) {
                header
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        if page == .settings { settings }
                        else { deviceList }
                    }.frame(maxWidth: 1000).padding(20)
                }
                .refreshable { await directory.refresh() }
                if widthClass != .regular {
                    HStack {
                        ForEach(Page.allCases) { destination in
                            Button {
                                page = destination
                            } label: {
                                VStack(spacing: 4) {
                                    Image(systemName: destination.icon)
                                    Text(destination.rawValue).font(.caption)
                                }.frame(maxWidth: .infinity, minHeight: 48)
                            }.buttonStyle(.plain)
                                .foregroundStyle(page == destination ? palette.blue : palette.muted)
                                .accessibilityAddTraits(page == destination ? .isSelected : [])
                        }
                    }.padding(8).background(palette.card)
                }
            }
        }
        .background(palette.background.ignoresSafeArea())
        .tint(palette.blue)
        .sheet(isPresented: $direct) { directConnection }
        .alert("Desklink", isPresented: Binding(get: { directory.notice != nil }, set: { if !$0 { directory.notice = nil } })) {
            Button("확인", role: .cancel) { directory.notice = nil }
        } message: { Text(directory.notice ?? "") }
    }

    private var header: some View {
        HStack(spacing: 12) {
            if widthClass != .regular { DesklinkMark() }
            Text(page.rawValue).font(.title2.weight(.bold)).accessibilityAddTraits(.isHeader)
            Spacer()
            if directory.authenticating || directory.loading { ProgressView().controlSize(.small) }
            if let account = directory.account {
                Menu {
                    Text(account.email)
                    Button("Google 계정 전환", systemImage: "person.crop.circle.badge.arrow.trianglehead.clockwise") {
                        directory.signIn()
                    }
                    Button("로그아웃", systemImage: "rectangle.portrait.and.arrow.right", role: .destructive) {
                        Task { await directory.signOut() }
                    }
                } label: {
                    Image(systemName: "person.crop.circle.fill").font(.title2)
                        .frame(width: 48, height: 48)
                        .background(palette.surface, in: RoundedRectangle(cornerRadius: 8))
                }.accessibilityLabel("계정 프로필").disabled(directory.authenticating)
            } else {
                Button("Google로 로그인") { directory.signIn() }
                    .buttonStyle(DesklinkPrimaryButtonStyle()).disabled(directory.authenticating)
            }
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 8)
        .frame(minHeight: 66)
        .overlay(alignment: .bottom) { Divider() }
    }

    private var deviceList: some View {
        let devices = directory.devices
        let listed = devices.filter { device in
            (page != .favorites || device.favorite == true) && (!online || device.online) &&
                (search.isEmpty || (device.name + " " + (device.os ?? "Windows")).localizedCaseInsensitiveContains(search))
        }.sorted {
            if $0.online != $1.online { return $0.online }
            return $0.name.localizedStandardCompare($1.name) == .orderedAscending
        }
        return Group {
            if directory.account != nil {
                HStack(spacing: 12) {
                    metric("등록된 컴퓨터", devices.count)
                    metric("온라인", devices.filter(\.online).count)
                    metric("오프라인", devices.filter { !$0.online }.count)
                }
                HStack(spacing: 10) {
                    HStack {
                        Image(systemName: "magnifyingglass").foregroundStyle(palette.muted)
                        TextField("컴퓨터 검색", text: $search)
                            .autocorrectionDisabled()
                    }.padding(.horizontal, 12).frame(minHeight: 48).background(palette.surface, in: RoundedRectangle(cornerRadius: 8))
                    Toggle("온라인", isOn: $online).toggleStyle(.button)
                    Button {
                        Task { await directory.refresh() }
                    } label: {
                        Image(systemName: "arrow.clockwise").frame(width: 48, height: 48)
                    }.buttonStyle(.plain).background(palette.surface, in: RoundedRectangle(cornerRadius: 8))
                        .accessibilityLabel("컴퓨터 목록 새로고침")
                }
            }
            if listed.isEmpty {
                VStack(spacing: 8) {
                    Image(systemName: page == .favorites ? "star" : "display").font(.title)
                    Text(directory.account == nil ? "Google 계정으로 내 컴퓨터를 찾으세요." : "표시할 컴퓨터가 없습니다.")
                    Button("호스트 직접 연결") { direct = true }.buttonStyle(.bordered).controlSize(.large)
                }.padding(24).frame(maxWidth: .infinity).background(palette.card, in: RoundedRectangle(cornerRadius: 12))
            }
            ForEach(listed) { device in row(device) }
        }
    }

    private func metric(_ text: String, _ number: Int) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(text).font(.caption).foregroundStyle(palette.muted)
            Text("\(number)대").font(.title3.bold()).monospacedDigit()
        }.frame(maxWidth: .infinity, alignment: .leading)
            .padding(12).background(palette.card, in: RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.line))
    }

    private func row(_ device: DesklinkDevice) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "display").font(.title3)
                .foregroundStyle(device.online ? palette.blue : palette.muted)
                .frame(width: 44, height: 44)
                .background(palette.surface, in: RoundedRectangle(cornerRadius: 10))
            VStack(alignment: .leading, spacing: 4) {
                Text(device.name).font(.headline).lineLimit(1).truncationMode(.middle)
                Text(device.os ?? "Windows").font(.caption).foregroundStyle(palette.muted)
                Label(device.online ? "온라인" : "오프라인", systemImage: "circle.fill")
                    .font(.caption2).foregroundStyle(device.online ? palette.green : palette.muted)
            }
            Spacer(minLength: 2)
            Button { Task { await directory.setFavorite(device) } } label: {
                Image(systemName: device.favorite == true ? "star.fill" : "star")
                    .frame(width: 48, height: 48)
            }.buttonStyle(.plain).foregroundStyle(device.favorite == true ? .yellow : palette.muted)
                .accessibilityLabel(device.favorite == true ? "즐겨찾기 제거" : "즐겨찾기 추가")
                .disabled(device.favorite == nil)
            Button {
                target = .cloud(device)
            } label: {
                Text("연결")
            }.buttonStyle(DesklinkPrimaryButtonStyle()).disabled(!device.online)
        }.padding(10).background(palette.card, in: RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.line))
    }

    private var settings: some View {
        VStack(alignment: .leading, spacing: 16) {
            Picker("화면 테마", selection: $theme) {
                Text("다크").tag("dark"); Text("라이트").tag("light"); Text("시스템").tag("system")
            }.pickerStyle(.segmented)
            Button { direct = true } label: { Label("호스트 직접 연결", systemImage: "link") }.controlSize(.large)
            Link("Windows 호스트 다운로드", destination: URL(string: "https://desk.junhyuk.site/Desklink-Windows.zip")!)
            Text("연결할 Windows 호스트에 로그인하고 이 PC를 등록하면 같은 계정으로 찾을 수 있습니다.")
                .foregroundStyle(palette.muted)
        }.padding(16).frame(maxWidth: .infinity, alignment: .leading).background(palette.card, in: RoundedRectangle(cornerRadius: 12))
    }

    private var directConnection: some View {
        NavigationStack {
            Form {
                TextField("https://호스트:포트", text: $address)
                    .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                SecureField("호스트 초대 코드", text: $invite)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                if invalidAddress { Text("신뢰하는 HTTPS 주소를 확인하세요.").foregroundStyle(.red) }
            }
            .navigationTitle("호스트 직접 연결")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("닫기") { direct = false; invite = "" } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("연결") {
                        guard let url = DesklinkPolicy.directAddress(address) else { invalidAddress = true; return }
                        let request = RemoteTarget.local(url, invite: invite.trimmingCharacters(in: .whitespacesAndNewlines))
                        invite = ""
                        invalidAddress = false
                        direct = false
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { target = request }
                    }.disabled(invite.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
    }
}

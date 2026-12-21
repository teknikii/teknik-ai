//! Windows only: per-user registry values (HKEY_CURRENT_USER, no admin rights) and the taskbar jump list.
use windows::core::{Interface, HSTRING, PCWSTR};
use windows::Win32::Foundation::ERROR_SUCCESS;
use windows::Win32::Storage::EnhancedStorage::PKEY_Title;
use windows::Win32::System::Com::StructuredStorage::{PropVariantChangeType, PROPVARIANT, PVCHF_DEFAULT};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED};
use windows::Win32::System::Registry::{RegCloseKey, RegCreateKeyW, RegDeleteTreeW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, REG_SZ};
use windows::Win32::System::Variant::VT_LPWSTR;
use windows::Win32::UI::Shell::Common::{IObjectArray, IObjectCollection};
use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;
use windows::Win32::UI::Shell::{DestinationList, EnumerableObjectCollection, ICustomDestinationList, IShellLinkW, ShellLink};

use super::shell::RegValue;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Writes string values under HKEY_CURRENT_USER, making the keys as needed.
pub fn set_values(values: &[RegValue]) -> Result<(), String> {
    for (key, name, data) in values {
        unsafe {
            let mut h = HKEY(std::ptr::null_mut());
            let r = RegCreateKeyW(HKEY_CURRENT_USER, &HSTRING::from(key.as_str()), &mut h);
            if r != ERROR_SUCCESS {
                return Err(format!("{key}: error {}", r.0));
            }
            let bytes: Vec<u8> = wide(data).iter().flat_map(|u| u.to_le_bytes()).collect();
            let value_name = HSTRING::from(*name);
            let name_ptr = if name.is_empty() { PCWSTR::null() } else { PCWSTR(value_name.as_ptr()) };
            let r = RegSetValueExW(h, name_ptr, None, REG_SZ, Some(bytes.as_slice()));
            let _ = RegCloseKey(h);
            if r != ERROR_SUCCESS {
                return Err(format!("{key}: error {}", r.0));
            }
        }
    }
    Ok(())
}

/// Removes whole key trees under HKEY_CURRENT_USER (missing keys are fine).
pub fn delete_trees(keys: &[&str]) {
    for key in keys {
        unsafe {
            let _ = RegDeleteTreeW(HKEY_CURRENT_USER, &HSTRING::from(*key));
        }
    }
}

/// Replaces the app's jump list with these tasks: (title, argument for this program).
pub fn set_jump_list(exe: &str, tasks: &[(&str, &str)]) -> windows::core::Result<()> {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let list: ICustomDestinationList = CoCreateInstance(&DestinationList, None, CLSCTX_INPROC_SERVER)?;
        let mut slots = 0u32;
        let _removed: IObjectArray = list.BeginList(&mut slots)?;
        let collection: IObjectCollection = CoCreateInstance(&EnumerableObjectCollection, None, CLSCTX_INPROC_SERVER)?;
        let exe_w = HSTRING::from(exe);
        for (title, arg) in tasks {
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
            link.SetPath(&exe_w)?;
            link.SetArguments(&HSTRING::from(*arg))?;
            link.SetIconLocation(&exe_w, 0)?;
            link.SetDescription(&HSTRING::from(*title))?;
            let store: IPropertyStore = link.cast()?;
            let mut title_value = PROPVARIANT::default();
            PropVariantChangeType(&mut title_value, &PROPVARIANT::from(*title), PVCHF_DEFAULT, VT_LPWSTR)?;
            store.SetValue(&PKEY_Title, &title_value)?;
            store.Commit()?;
            collection.AddObject(&link)?;
        }
        let tasks_array: IObjectArray = collection.cast()?;
        list.AddUserTasks(&tasks_array)?;
        list.CommitList()?;
    }
    Ok(())
}

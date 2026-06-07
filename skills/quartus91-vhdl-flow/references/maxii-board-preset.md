# MAX II EPM1270T144C5 Lab Board Preset

Use this reference when assigning pins or choosing modules for `boardPreset: "maxii_epm1270t144c5_lab"`.

## Board Defaults

- Family: `MAX II`
- Device: `EPM1270T144C5`
- Package filter: `TQFP`
- Pin count filter: `144`
- Speed grade filter: `5`
- I/O standard: `3.3-V LVTTL`
- Temperature range: `0` to `85`
- Regulator external supply: `3.3V`

## Resource Map

| Resource | Expansion |
|---|---|
| `clock` | `clk = PIN_18` |
| `reset` | `reset/areset = PIN_61` |
| `button` | `btn = PIN_20` |
| `pwm_output` | `PIN_80` |
| `logic_input_8` | index `0..7 = PIN_134, PIN_133, PIN_132, PIN_131, PIN_130, PIN_129, PIN_127, PIN_125` |
| `logic_output_5` | index `0..4 = PIN_80, PIN_79, PIN_78, PIN_77, PIN_76` |
| `leds` | `LD0..LD15 = PIN_80, PIN_79, PIN_78, PIN_77, PIN_76, PIN_75, PIN_74, PIN_73, PIN_144, PIN_143, PIN_142, PIN_141, PIN_140, PIN_139, PIN_138, PIN_137` |
| `switches` | `SW0..SW7 = PIN_134, PIN_133, PIN_132, PIN_131, PIN_130, PIN_129, PIN_127, PIN_125` |
| `buttons` | `BTN0..BTN7 = PIN_61, PIN_20, PIN_89, PIN_91, PIN_121, PIN_122, PIN_123, PIN_124` |
| `seven_segment_segments` | `seg[0..6] = PIN_52, PIN_53, PIN_55, PIN_57, PIN_58, PIN_59, PIN_62` |
| `seven_segment_decimal_point` | decimal point `AP = PIN_51` |
| `seven_segment_pdf_segments` | `AA, AB, AC, AD, AE, AF, AG, AP = PIN_62, PIN_59, PIN_58, PIN_57, PIN_55, PIN_53, PIN_52, PIN_51` |
| `seven_segment_digits` | `cat[0..7] = PIN_63, PIN_66, PIN_67, PIN_68, PIN_69, PIN_70, PIN_30, PIN_31` |
| `buzzer` | `PIN_60` |
| `dot_matrix_rows` | `ROW0..ROW7 = PIN_8, PIN_7, PIN_6, PIN_5, PIN_4, PIN_3, PIN_2, PIN_1` |
| `dot_matrix_red_cols` | `COLR0..COLR7 = PIN_22, PIN_21, PIN_16, PIN_15, PIN_14, PIN_13, PIN_12, PIN_11` |
| `dot_matrix_green_cols` | `COLG0..COLG7 = PIN_45, PIN_44, PIN_43, PIN_42, PIN_41, PIN_40, PIN_39, PIN_38` |
| `keypad_rows` | `row[0..3] = PIN_111, PIN_112, PIN_113, PIN_114` |
| `keypad_cols` | `col[0..3] = PIN_117, PIN_118, PIN_119, PIN_120` |
| `ps2` | `signal_clk = PIN_71`, `signal_data = PIN_72` |
| `uart1` | `signal_rx = PIN_86`, `signal_tx = PIN_85` |
| `uart2` | `signal_rx = PIN_84`, `signal_tx = PIN_81` |
| `vga` | `signal_red1 = PIN_137`, `signal_red0 = PIN_138`, `signal_green1 = PIN_139`, `signal_green0 = PIN_140`, `signal_blue1 = PIN_141`, `signal_blue0 = PIN_142`, `signal_hsync = PIN_143`, `signal_vsync = PIN_144` |
| `fram` | `signal_si = PIN_23`, `signal_sck = PIN_24`, `signal_cs = PIN_27`, `signal_so = PIN_28` |
| `adc_ads7816` | `signal_cs = PIN_96`, `signal_clk = PIN_97`, `signal_dat = PIN_98` |
| `dac_tlv5638` | `signal_clk = PIN_87`, `signal_dat = PIN_88`, `signal_cs = PIN_93` |
| `i2c_shared` | `signal_scl = PIN_49`, `signal_sda = PIN_50` |
| `temperature_sensor` | same I2C pins as `i2c_shared`; DS1775 address `0x90` |
| `eeprom_24lc02` | same I2C pins as `i2c_shared`; 24LC02 address `0xA4` |
| `lcd12864_control` | `signal_rd = PIN_32`, `signal_wr = PIN_37`, `signal_a0 = PIN_48`, `signal_rst = PIN_109`, `signal_cs = PIN_108` |
| `lcd12864_data` | `signal[7..0] = PIN_107, PIN_106, PIN_105, PIN_104, PIN_103, PIN_102, PIN_110, PIN_101` |
| `lcd12864` | named `signal_rd`, `signal_wr`, `signal_a0`, `signal_rst`, `signal_cs`, `signal_d7..signal_d0` on all LCM12864 pins |

## Conflict Notes

- `vga` uses `PIN_137..PIN_144`, which overlap `LD15..LD8`.
- `logic_output_5`, `pwm_output`, and low LEDs all start at `PIN_80`.
- `temperature_sensor`, `eeprom_24lc02`, and `i2c_shared` are the same physical SCL/SDA bus.
- `reset` is BTN0 (`PIN_61`); the single `button` resource is BTN1 (`PIN_20`).
- `seven_segment_segments` follows the historical project bus order and excludes the decimal point. Use `seven_segment_pdf_segments` when the user's names are `AA..AP`.

## Binding Examples

```json
[
  { "resource": "clock", "signal": "clk" },
  { "resource": "reset", "signal": "reset" },
  { "resource": "switches", "signal": "sw", "count": 8 },
  { "resource": "leds", "signal": "led", "count": 8 },
  { "resource": "seven_segment_segments", "signal": "seg" },
  { "resource": "seven_segment_digits", "signal": "cat" }
]
```

```json
[
  { "resource": "lcd12864_control", "signal": "lcd" },
  { "resource": "lcd12864_data", "signal": "lcd_data" }
]
```

The first LCD binding expands to `lcd_rd`, `lcd_wr`, `lcd_a0`, `lcd_rst`, `lcd_cs`. The second expands to `lcd_data[7]..lcd_data[0]`.
